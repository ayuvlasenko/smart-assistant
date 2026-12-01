import { FastifyBaseLogger, FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Histogram } from "prom-client";
import { AppLogger } from "./app-logger.js";
import { CacheCondition, CacheService } from "./cache-service.js";
import { LockHoldTimeoutError, LockLostError } from "./lock-errors.js";
import { MetricsService } from "./metrics-service.js";

export interface Lock {
    key: string;
    token: string;
}

export interface LockOptions {
    name: string;
    ttlMilliseconds: number;
    maxHoldMilliseconds: number;
}

export interface ReleasableLock extends Lock, AsyncDisposable {}

export interface HeldLock extends ReleasableLock {
    signal: AbortSignal;
}

interface LockHold extends AsyncDisposable {
    signal: AbortSignal;
}

const retryMilliseconds = 50;
const slowWaitSeconds = 1;

export class LockService {
    private readonly queues = new Map<string, Promise<void>>();
    private readonly waitDuration: Histogram<"name">;
    private readonly holdDuration: Histogram<"name">;
    private readonly cache: CacheService;
    private readonly log: FastifyBaseLogger;

    constructor(
        cache: CacheService,
        log: FastifyBaseLogger,
        metrics: MetricsService,
    ) {
        this.cache = cache;
        this.log = log;

        this.waitDuration = metrics.histogram({
            name: "lock_wait_seconds",
            help: "Time spent waiting for a lock",
            labelNames: ["name"],
            buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 2, 5, 10, 30, 60],
        });
        this.holdDuration = metrics.histogram({
            name: "lock_hold_seconds",
            help: "Time a lock was held",
            labelNames: ["name"],
            buckets: [0.01, 0.05, 0.1, 0.5, 1, 2, 5, 10, 30, 60],
        });
    }

    async acquire(key: string, options: LockOptions): Promise<HeldLock> {
        const startedAt = performance.now();
        const leaveQueue = await this.waitForTurn(key);

        try {
            return await this.takeLock(key, options, startedAt, leaveQueue);
        } catch (err) {
            leaveQueue();
            throw err;
        }
    }

    async tryAcquire(
        key: string,
        ttlMilliseconds: number,
    ): Promise<ReleasableLock | undefined> {
        const lock = await this.take(key, ttlMilliseconds);

        return (
            lock && {
                ...lock,
                [Symbol.asyncDispose]: () => this.release(lock),
            }
        );
    }

    async claim(key: string, ttlMilliseconds: number): Promise<boolean> {
        return (await this.take(key, ttlMilliseconds)) !== undefined;
    }

    heldCondition(lock: Lock): CacheCondition {
        return { key: lock.key, value: lock.token };
    }

    private async take(
        key: string,
        ttlMilliseconds: number,
    ): Promise<Lock | undefined> {
        const token = randomUUID();
        const isTaken = await this.cache.set(key, token, {
            ttlMilliseconds,
            ifMissing: true,
        });

        return isTaken ? { key, token } : undefined;
    }

    private async release(lock: Lock): Promise<void> {
        await this.cache.delete(lock.key, {
            ifEquals: this.heldCondition(lock),
        });
    }

    private async waitForTurn(key: string): Promise<() => void> {
        const previous = this.queues.get(key);
        const { promise: turn, resolve: endTurn } =
            Promise.withResolvers<void>();
        const tail = (previous ?? Promise.resolve()).then(() => turn);

        this.queues.set(key, tail);
        await previous;

        return () => {
            endTurn();

            if (this.queues.get(key) === tail) {
                this.queues.delete(key);
            }
        };
    }

    private async takeLock(
        key: string,
        options: LockOptions,
        startedAt: number,
        leaveQueue: () => void,
    ): Promise<HeldLock> {
        const lock = await this.waitForLock(key, options, startedAt);
        const stopTimer = this.holdDuration.startTimer({ name: options.name });
        const hold = this.hold(lock, options);

        hold.signal.addEventListener("abort", leaveQueue, { once: true });

        return {
            ...lock,
            signal: hold.signal,
            [Symbol.asyncDispose]: async () => {
                try {
                    await hold[Symbol.asyncDispose]();
                    await this.releaseHeld(lock, options.name);
                } finally {
                    stopTimer();
                    leaveQueue();
                }
            },
        };
    }

    private async releaseHeld(lock: Lock, name: string): Promise<void> {
        try {
            await this.release(lock);
        } catch (err) {
            this.log.warn(
                { err, lock: name },
                "Lock release failed, the lock expires with its TTL",
            );
        }
    }

    private async waitForLock(
        key: string,
        { name, ttlMilliseconds }: LockOptions,
        startedAt: number,
    ): Promise<Lock> {
        let lock = await this.take(key, ttlMilliseconds);

        while (!lock) {
            await delay(retryMilliseconds);
            lock = await this.take(key, ttlMilliseconds);
        }

        const waitedSeconds = (performance.now() - startedAt) / 1000;
        this.waitDuration.observe({ name }, waitedSeconds);

        if (waitedSeconds >= slowWaitSeconds) {
            this.log.warn({ lock: name, waitedSeconds }, "Lock wait was slow");
        }

        return lock;
    }

    private hold(
        lock: Lock,
        { name, ttlMilliseconds, maxHoldMilliseconds }: LockOptions,
    ): LockHold {
        const controller = new AbortController();
        let renewal: Promise<unknown> = Promise.resolve();
        const renewTimer = setInterval(() => {
            renewal = this.extend(lock, ttlMilliseconds)
                .then((isExtended) => {
                    if (!isExtended) {
                        this.log.warn({ lock: name }, "Lock was lost");
                        controller.abort(new LockLostError(name));
                    }
                })
                .catch((err: unknown) => {
                    this.log.warn({ err, lock: name }, "Lock extension failed");
                });
        }, ttlMilliseconds / 3);
        const holdTimer = setTimeout(() => {
            this.log.warn(
                { lock: name, maxHoldMilliseconds },
                "Lock was held too long",
            );
            controller.abort(
                new LockHoldTimeoutError(name, maxHoldMilliseconds),
            );
        }, maxHoldMilliseconds);

        controller.signal.addEventListener(
            "abort",
            () => {
                clearInterval(renewTimer);
            },
            { once: true },
        );

        return {
            signal: controller.signal,
            [Symbol.asyncDispose]: async () => {
                clearInterval(renewTimer);
                clearTimeout(holdTimer);
                await renewal;
            },
        };
    }

    private extend(lock: Lock, ttlMilliseconds: number): Promise<boolean> {
        return this.cache.expire(lock.key, ttlMilliseconds, {
            ifEquals: this.heldCondition(lock),
        });
    }
}

export default fp(
    async function lockPlugin(fastify: FastifyInstance) {
        const appLogger = fastify.getDecorator<AppLogger>("appLogger");

        fastify.decorate(
            "lockService",
            new LockService(
                fastify.getDecorator<CacheService>("cache"),
                appLogger.child({ module: "lock" }),
                fastify.getDecorator<MetricsService>("metrics"),
            ),
        );
    },
    {
        name: "lock-service",
        dependencies: ["app-logger", "cache", "metrics"],
    },
);
