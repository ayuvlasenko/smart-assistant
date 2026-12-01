import { Value } from "@sinclair/typebox/value";
import { FastifyBaseLogger } from "fastify";
import {
    webappSocketCloseCodes,
    WebappSocketEventData,
    WebappSocketEventType,
    WebappSocketMessage,
    webappSocketMessageSchema,
    WebappSocketProtocol,
    WebappSocketReply,
    webappSocketReplyType,
    WebappSocketRequestData,
    WebappSocketRequestType,
    webappSocketTransport,
} from "webapp-protocol/webapp-socket-protocol";
import type { RawData, WebSocket } from "ws";
import { isAllowed, TelegramGuard } from "../telegram/telegram-guard.js";
import { UserEntity } from "../users/user-entity.js";
import { WebappSessions } from "./webapp-sessions.js";

export interface WebappSocketContext<
    P extends WebappSocketProtocol = WebappSocketProtocol,
> {
    user: UserEntity;
    send: <K extends WebappSocketEventType<P>>(
        type: K,
        data: WebappSocketEventData<P, K>,
    ) => void;
}

export type WebappSocketHandlers<P extends WebappSocketProtocol> = {
    [K in WebappSocketRequestType<P>]: (
        data: WebappSocketRequestData<P, K>,
        context: WebappSocketContext<P>,
    ) => WebappSocketReply<P, K> | Promise<WebappSocketReply<P, K>>;
};

export interface WebappSocketApp<
    P extends WebappSocketProtocol = WebappSocketProtocol,
> {
    protocol: P;
    guard: TelegramGuard;
    requests: WebappSocketHandlers<P>;
    open?: (context: WebappSocketContext<P>) => void | Promise<void>;
    close?: (context: WebappSocketContext<P>) => void;
}

export interface WebappSocketTimeouts {
    authMilliseconds: number;
    idleMilliseconds: number;
    accessCheckMilliseconds: number;
}

export interface WebappSocketLifecycle {
    opened: (connection: WebappSocketConnection, user: UserEntity) => void;
    closed: (connection: WebappSocketConnection, user: UserEntity) => void;
}

export const webappSocketMessageBudget = {
    burst: 40,
    perSecond: 20,
} as const;

const internalErrorCloseCode = 1011;

export class WebappSocketConnection {
    private readonly socket: WebSocket;
    private readonly sessions: WebappSessions;
    private readonly app: WebappSocketApp;
    private readonly log: FastifyBaseLogger;
    private readonly timeouts: WebappSocketTimeouts;
    private readonly lifecycle: WebappSocketLifecycle;
    private readonly openedAt = Date.now();
    private token: string | undefined;
    private user: UserEntity | undefined;
    private messages = Promise.resolve();
    private timer: NodeJS.Timeout;
    private checkedAt = 0;
    private isOpened = false;
    private budget: number = webappSocketMessageBudget.burst;
    private budgetFilledAt = Date.now();

    constructor(
        socket: WebSocket,
        sessions: WebappSessions,
        app: WebappSocketApp,
        log: FastifyBaseLogger,
        timeouts: WebappSocketTimeouts,
        lifecycle: WebappSocketLifecycle,
    ) {
        this.socket = socket;
        this.sessions = sessions;
        this.app = app;
        this.log = log;
        this.timeouts = timeouts;
        this.lifecycle = lifecycle;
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

            this.enqueue(() => this.receive(data, isBinary));
        });
        this.socket.on("error", (err) => {
            this.log.warn({ err }, "Webapp socket failed");
        });
        this.socket.on("close", (code) => {
            clearTimeout(this.timer);
            this.enqueue(async () => {
                this.finish();
            });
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

    deliver(type: string, data: unknown): void {
        this.enqueue(async () => {
            if (this.token !== undefined && (await this.authorize())) {
                this.send({ type, data });
            }
        });
    }

    private enqueue(step: () => Promise<void>): void {
        this.messages = this.messages.then(step).catch((err: unknown) => {
            this.log.error({ err }, "Webapp socket message failed");
            this.socket.close(internalErrorCloseCode);
        });
    }

    private async receive(data: RawData, isBinary: boolean): Promise<void> {
        if (this.socket.readyState !== this.socket.OPEN) {
            return;
        }

        const message = isBinary ? undefined : parseMessage(data);

        if (!message) {
            this.socket.close(webappSocketCloseCodes.badMessage);
            return;
        }

        if (message.type === "auth") {
            await this.authenticate(message);
            return;
        }

        if (this.token === undefined) {
            this.socket.close(webappSocketCloseCodes.unauthorized);
            return;
        }

        if (message.type === "ping") {
            await this.answerPing(message);
            return;
        }

        await this.answerRequest(message);
    }

    private async authenticate(message: WebappSocketMessage): Promise<void> {
        if (
            this.token !== undefined ||
            message.id === undefined ||
            !Value.Check(webappSocketTransport.requests.auth.data, message.data)
        ) {
            this.socket.close(webappSocketCloseCodes.badMessage);
            return;
        }

        this.token = message.data.token;

        const user = await this.authorize();

        if (!user || this.socket.readyState !== this.socket.OPEN) {
            return;
        }

        this.restartIdleTimer();
        this.isOpened = true;
        this.lifecycle.opened(this, user);
        this.reply(message.id, {});
        await this.app.open?.(this.contextOf(user));
    }

    private async answerPing(message: WebappSocketMessage): Promise<void> {
        if (
            message.id === undefined ||
            !Value.Check(webappSocketTransport.requests.ping.data, message.data)
        ) {
            this.socket.close(webappSocketCloseCodes.badMessage);
            return;
        }

        if (await this.authorize()) {
            this.restartIdleTimer();
            this.reply(message.id, { time: Date.now() });
        }
    }

    private async answerRequest(message: WebappSocketMessage): Promise<void> {
        const request = Object.hasOwn(this.app.protocol.requests, message.type)
            ? this.app.protocol.requests[message.type]
            : undefined;

        if (
            !request ||
            !Value.Check(request.data, message.data) ||
            (request.reply && message.id === undefined)
        ) {
            this.socket.close(webappSocketCloseCodes.badMessage);
            return;
        }

        const user = await this.authorize();

        if (!user) {
            return;
        }

        this.restartIdleTimer();

        const answer = await this.app.requests[message.type]?.(
            message.data,
            this.contextOf(user),
        );

        if (request.reply && message.id !== undefined) {
            this.reply(message.id, answer);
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

    private async authorize(): Promise<UserEntity | undefined> {
        if (
            this.user &&
            Date.now() - this.checkedAt < this.timeouts.accessCheckMilliseconds
        ) {
            return this.user;
        }

        const user = await this.sessions.find(this.token ?? "");

        if (!user) {
            this.socket.close(webappSocketCloseCodes.unauthorized);
            return undefined;
        }

        this.user = user;

        if (!(await isAllowed(this.app.guard, user))) {
            this.socket.close(webappSocketCloseCodes.forbidden);
            return undefined;
        }

        this.checkedAt = Date.now();

        return user;
    }

    private finish(): void {
        if (!this.isOpened || !this.user) {
            return;
        }

        this.lifecycle.closed(this, this.user);

        try {
            this.app.close?.(this.contextOf(this.user));
        } catch (err) {
            this.log.error({ err }, "Webapp socket close hook failed");
        }
    }

    private contextOf(user: UserEntity): WebappSocketContext {
        return {
            user,
            send: (type, data) => {
                this.send({ type, data });
            },
        };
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

    private reply(id: number, data: unknown): void {
        this.send({ type: webappSocketReplyType, id, data });
    }

    private send(message: WebappSocketMessage): void {
        if (this.socket.readyState === this.socket.OPEN) {
            this.socket.send(JSON.stringify(message));
        }
    }
}

function parseMessage(data: RawData): WebappSocketMessage | undefined {
    if (!Buffer.isBuffer(data)) {
        return undefined;
    }

    try {
        const message: unknown = JSON.parse(data.toString());

        return Value.Check(webappSocketMessageSchema, message)
            ? message
            : undefined;
    } catch {
        return undefined;
    }
}
