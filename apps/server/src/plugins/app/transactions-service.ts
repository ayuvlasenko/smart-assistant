import { FastifyBaseLogger, FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { ClientSession, MongoClient } from "mongodb";
import { Histogram } from "prom-client";
import { AppLogger } from "./app-logger.js";
import { MetricsService } from "./metrics-service.js";
import { TransactionTimeoutError } from "./transaction-errors.js";

export type TransactionEffect = () => Promise<void> | void;

export interface Transaction {
    session: ClientSession;
    afterCommit(effect: TransactionEffect): void;
}

export interface TransactionsOptions {
    timeoutMilliseconds?: number;
}

const defaultTimeoutMilliseconds = 10_000;

export class TransactionsService<TName extends string = string> {
    private readonly attempts: Histogram<"name">;
    private readonly duration: Histogram<"name">;
    private readonly client: MongoClient;
    private readonly log: FastifyBaseLogger;
    private readonly timeoutMilliseconds: number;

    constructor(
        client: MongoClient,
        log: FastifyBaseLogger,
        metrics: MetricsService,
        options: TransactionsOptions = {},
    ) {
        this.client = client;
        this.log = log;
        this.timeoutMilliseconds =
            options.timeoutMilliseconds ?? defaultTimeoutMilliseconds;

        this.attempts = metrics.histogram({
            name: "transaction_attempts",
            help: "Times a transaction ran its callback until it committed or failed",
            labelNames: ["name"],
            buckets: [1, 2, 3, 5, 8, 13, 21],
        });
        this.duration = metrics.histogram({
            name: "transaction_duration_seconds",
            help: "Time of a transaction with its retries, without the effects after the commit",
            labelNames: ["name"],
            buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 2, 5, 10],
        });
    }

    async run<TResult>(
        name: TName,
        callback: (tx: Transaction) => Promise<TResult>,
    ): Promise<TResult> {
        const startedAt = performance.now();
        let attempts = 0;
        let committedEffects: TransactionEffect[] = [];
        let lastError: unknown;
        let result: TResult;

        try {
            result = await this.client.withSession((session) =>
                session.withTransaction(async () => {
                    if (attempts > 0 && this.isTimeOver(startedAt)) {
                        throw new TransactionTimeoutError(
                            name,
                            this.timeoutMilliseconds,
                            { cause: lastError },
                        );
                    }

                    const effects: TransactionEffect[] = [];

                    attempts += 1;
                    committedEffects = effects;

                    try {
                        return await callback({
                            session,
                            afterCommit: (effect) => {
                                effects.push(effect);
                            },
                        });
                    } catch (err) {
                        lastError = err;
                        throw err;
                    }
                }),
            );
        } finally {
            this.attempts.observe({ name }, attempts);
            this.duration.observe(
                { name },
                (performance.now() - startedAt) / 1000,
            );
        }

        await this.runEffects(name, committedEffects);

        return result;
    }

    private isTimeOver(startedAt: number): boolean {
        return performance.now() - startedAt >= this.timeoutMilliseconds;
    }

    private async runEffects(
        name: string,
        effects: TransactionEffect[],
    ): Promise<void> {
        for (const effect of effects) {
            try {
                await effect();
            } catch (err) {
                this.log.error(
                    { err, transaction: name },
                    "Effect after a transaction commit failed",
                );
            }
        }
    }
}

export default fp(
    async function transactionsPlugin(fastify: FastifyInstance) {
        const appLogger = fastify.getDecorator<AppLogger>("appLogger");

        fastify.decorate(
            "transactions",
            new TransactionsService(
                fastify.mongo.client,
                appLogger.child({ module: "transactions" }),
                fastify.getDecorator<MetricsService>("metrics"),
            ),
        );
    },
    {
        name: "transactions",
        dependencies: ["@fastify/mongodb", "app-logger", "metrics"],
    },
);
