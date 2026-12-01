import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { FastifyBaseLogger } from "fastify";
import type { RawData, WebSocket } from "ws";
import { isAllowed, TelegramGuard } from "../telegram/telegram-guard.js";
import { UserEntity } from "../users/user-entity.js";
import { WebappSessions } from "./webapp-sessions.js";

export interface WebappSocketRoute {
    guard: TelegramGuard;
    log: FastifyBaseLogger;
}

export interface WebappSocketTimeouts {
    authMilliseconds: number;
    idleMilliseconds: number;
    accessCheckMilliseconds: number;
}

export const webappSocketCloseCodes = {
    badMessage: 4400,
    unauthorized: 4401,
    forbidden: 4403,
    idle: 4408,
    tooManyMessages: 4429,
} as const;

export const webappSocketMessageBudget = {
    burst: 40,
    perSecond: 20,
} as const;

const clientMessageSchema = Type.Union([
    Type.Object({ type: Type.Literal("auth"), token: Type.String() }),
    Type.Object({
        type: Type.Literal("ping"),
        id: Type.Optional(Type.Number()),
    }),
]);

type ClientMessage = Static<typeof clientMessageSchema>;

type ServerMessage =
    { type: "ready" } | { type: "pong"; id?: number; time: number };

const internalErrorCloseCode = 1011;

export class WebappSocketConnection {
    private readonly socket: WebSocket;
    private readonly sessions: WebappSessions;
    private readonly guard: TelegramGuard;
    private readonly log: FastifyBaseLogger;
    private readonly timeouts: WebappSocketTimeouts;
    private readonly openedAt = Date.now();
    private token: string | undefined;
    private user: UserEntity | undefined;
    private messages = Promise.resolve();
    private timer: NodeJS.Timeout;
    private checkedAt = 0;
    private budget: number = webappSocketMessageBudget.burst;
    private budgetFilledAt = Date.now();

    constructor(
        socket: WebSocket,
        sessions: WebappSessions,
        { guard, log }: WebappSocketRoute,
        timeouts: WebappSocketTimeouts,
    ) {
        this.socket = socket;
        this.sessions = sessions;
        this.guard = guard;
        this.log = log;
        this.timeouts = timeouts;
        this.timer = this.closeAfter(
            timeouts.authMilliseconds,
            webappSocketCloseCodes.unauthorized,
        );
    }

    listen(): void {
        this.socket.on("message", (data, isBinary) => {
            if (this.socket.readyState !== this.socket.OPEN) {
                return;
            }

            if (!this.takeFromBudget()) {
                this.socket.close(webappSocketCloseCodes.tooManyMessages);
                return;
            }

            this.messages = this.messages
                .then(() => this.receive(data, isBinary))
                .catch((err: unknown) => {
                    this.log.error({ err }, "Webapp socket message failed");
                    this.socket.close(internalErrorCloseCode);
                });
        });
        this.socket.on("error", (err) => {
            this.log.warn({ err }, "Webapp socket failed");
        });
        this.socket.on("close", (code) => {
            clearTimeout(this.timer);
            this.log.info(
                {
                    botId: this.user?.botId,
                    userId: this.user?._id,
                    code,
                    durationSeconds: Math.round(
                        (Date.now() - this.openedAt) / 1000,
                    ),
                },
                "Webapp socket closed",
            );
        });
    }

    private async receive(data: RawData, isBinary: boolean): Promise<void> {
        if (this.socket.readyState !== this.socket.OPEN) {
            return;
        }

        const message = isBinary ? undefined : parseClientMessage(data);

        if (!message) {
            this.socket.close(webappSocketCloseCodes.badMessage);
            return;
        }

        if (message.type === "auth") {
            await this.authenticate(message.token);
            return;
        }

        await this.answerPing(message.id);
    }

    private async authenticate(token: string): Promise<void> {
        if (this.token !== undefined) {
            this.socket.close(webappSocketCloseCodes.badMessage);
            return;
        }

        if (await this.authorize(token)) {
            this.token = token;
            this.send({ type: "ready" });
        }
    }

    private async answerPing(id: number | undefined): Promise<void> {
        if (this.token === undefined) {
            this.socket.close(webappSocketCloseCodes.unauthorized);
            return;
        }

        if (await this.authorize(this.token)) {
            this.send({ type: "pong", id, time: Date.now() });
        }
    }

    private takeFromBudget(): boolean {
        const now = Date.now();
        const earned =
            ((now - this.budgetFilledAt) / 1000) *
            webappSocketMessageBudget.perSecond;

        this.budget = Math.min(
            webappSocketMessageBudget.burst,
            this.budget + earned,
        );
        this.budgetFilledAt = now;

        if (this.budget < 1) {
            return false;
        }

        this.budget -= 1;

        return true;
    }

    private async authorize(token: string): Promise<boolean> {
        if (
            this.user &&
            Date.now() - this.checkedAt < this.timeouts.accessCheckMilliseconds
        ) {
            this.restartIdleTimer();
            return true;
        }

        this.user = await this.sessions.find(token);

        if (!this.user) {
            this.socket.close(webappSocketCloseCodes.unauthorized);
            return false;
        }

        if (!(await isAllowed(this.guard, this.user))) {
            this.socket.close(webappSocketCloseCodes.forbidden);
            return false;
        }

        this.checkedAt = Date.now();
        this.restartIdleTimer();

        return true;
    }

    private restartIdleTimer(): void {
        clearTimeout(this.timer);
        this.timer = this.closeAfter(
            this.timeouts.idleMilliseconds,
            webappSocketCloseCodes.idle,
        );
    }

    private closeAfter(milliseconds: number, code: number): NodeJS.Timeout {
        return setTimeout(() => {
            this.socket.close(code);
        }, milliseconds);
    }

    private send(message: ServerMessage): void {
        this.socket.send(JSON.stringify(message));
    }
}

function parseClientMessage(data: RawData): ClientMessage | undefined {
    if (!Buffer.isBuffer(data)) {
        return undefined;
    }

    try {
        const message: unknown = JSON.parse(data.toString());

        return Value.Check(clientMessageSchema, message) ? message : undefined;
    } catch {
        return undefined;
    }
}
