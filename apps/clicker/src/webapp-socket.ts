import { Check } from "@sinclair/typebox/value";
import {
    listReservedWebappSocketTypes,
    webappSocketCloseCodes,
    type WebappSocketEventData,
    type WebappSocketEventType,
    type WebappSocketMessage,
    webappSocketMessageSchema,
    type WebappSocketProtocol,
    type WebappSocketRepliedType,
    type WebappSocketReply,
    webappSocketReplyType,
    type WebappSocketRequestData,
    type WebappSocketSilentType,
} from "webapp-protocol/webapp-socket-protocol";
import { SessionRefusedError } from "./clicker-session.ts";

export type WebappSocketStatus =
    "connecting" | "ready" | "waiting" | "expired" | "forbidden";

export interface WebappSocketOptions<P extends WebappSocketProtocol> {
    url: string;
    protocol: P;
    openSession: () => Promise<string>;
    onStatus: (status: WebappSocketStatus) => void;
    createSocket?: (url: string) => WebSocket;
    random?: () => number;
}

interface PendingReply {
    timer: ReturnType<typeof setTimeout>;
    resolve: (data: unknown) => void;
    reject: (err: Error) => void;
}

type EventListener = (data: unknown) => void;

export const webappSocketTimings = {
    connectMilliseconds: 8_000,
    heartbeatMilliseconds: 25_000,
    replyMilliseconds: 5_000,
    resumeReplyMilliseconds: 1_500,
    firstRetryMilliseconds: 500,
    maxRetryMilliseconds: 10_000,
} as const;

const openState = 1;

export class WebappSocket<P extends WebappSocketProtocol> {
    private readonly url: string;
    private readonly protocol: P;
    private readonly openSession: () => Promise<string>;
    private readonly onStatus: (status: WebappSocketStatus) => void;
    private readonly createSocket: (url: string) => WebSocket;
    private readonly random: () => number;
    private readonly replies = new Map<number, PendingReply>();
    private readonly listeners = new Map<string, Set<EventListener>>();
    private status: WebappSocketStatus = "waiting";
    private socket: WebSocket | undefined;
    private token: string | undefined;
    private attempt = 0;
    private lastId = 0;
    private isStopped = true;
    private retryTimer: ReturnType<typeof setTimeout> | undefined;
    private connectTimer: ReturnType<typeof setTimeout> | undefined;
    private heartbeatTimer: ReturnType<typeof setInterval> | undefined;

    constructor({
        url,
        protocol,
        openSession,
        onStatus,
        createSocket = (socketUrl) => new WebSocket(socketUrl),
        random = Math.random,
    }: WebappSocketOptions<P>) {
        const reserved = listReservedWebappSocketTypes(protocol);

        if (reserved.length) {
            throw new Error(
                `Webapp socket protocol "${protocol.name}" uses the reserved types ${reserved.join(", ")}`,
            );
        }

        this.url = url;
        this.protocol = protocol;
        this.openSession = openSession;
        this.onStatus = onStatus;
        this.createSocket = createSocket;
        this.random = random;
    }

    start(): void {
        this.isStopped = false;
        void this.connect();
    }

    stop(): void {
        this.isStopped = true;
        clearTimeout(this.retryTimer);
        this.dropSocket();
    }

    resume(): void {
        if (this.isStopped) {
            return;
        }

        if (this.status === "waiting") {
            clearTimeout(this.retryTimer);
            void this.connect();
            return;
        }

        if (this.status === "ready") {
            this.probe(webappSocketTimings.resumeReplyMilliseconds);
        }
    }

    async request<K extends WebappSocketRepliedType<P>>(
        type: K,
        data: WebappSocketRequestData<P, K>,
        timeoutMilliseconds: number = webappSocketTimings.replyMilliseconds,
    ): Promise<WebappSocketReply<P, K>> {
        const schema = this.protocol.requests[type]?.reply;

        if (this.status !== "ready" || !schema) {
            throw new Error("The socket is not ready");
        }

        const reply = await this.call(type, data, timeoutMilliseconds);

        if (!Check(schema, reply)) {
            throw new Error(`The reply to "${type}" is not valid`);
        }

        return reply as WebappSocketReply<P, K>;
    }

    send<K extends WebappSocketSilentType<P>>(
        type: K,
        data: WebappSocketRequestData<P, K>,
    ): boolean {
        if (this.status !== "ready" || !this.socket) {
            return false;
        }

        this.socket.send(JSON.stringify({ type, data }));

        return true;
    }

    on<K extends WebappSocketEventType<P>>(
        type: K,
        listener: (data: WebappSocketEventData<P, K>) => void,
    ): () => void {
        const listeners = this.listeners.get(type) ?? new Set();

        this.listeners.set(type, listeners);
        listeners.add(listener);

        return () => {
            listeners.delete(listener);
        };
    }

    private call(
        type: string,
        data: unknown,
        timeoutMilliseconds: number,
    ): Promise<unknown> {
        const socket = this.socket;

        if (!socket) {
            return Promise.reject(new Error("The socket is not ready"));
        }

        this.lastId += 1;

        const id = this.lastId;

        return new Promise((resolve, reject) => {
            this.replies.set(id, {
                timer: setTimeout(() => {
                    this.replies.delete(id);
                    reject(new Error(`The server did not answer "${type}"`));
                }, timeoutMilliseconds),
                resolve,
                reject,
            });
            socket.send(JSON.stringify({ type, id, data }));
        });
    }

    private async connect(): Promise<void> {
        this.setStatus("connecting");

        try {
            this.token ??= await this.openSession();
        } catch (err) {
            if (err instanceof SessionRefusedError) {
                this.finish("expired");
            } else {
                this.retryLater();
            }

            return;
        }

        if (this.isStopped) {
            return;
        }

        const socket = this.createSocket(this.url);
        const token = this.token;

        this.socket = socket;
        this.connectTimer = setTimeout(() => {
            this.reconnectNow();
        }, webappSocketTimings.connectMilliseconds);
        socket.onopen = () => {
            this.call(
                "auth",
                { token },
                webappSocketTimings.connectMilliseconds,
            )
                .then(() => {
                    if (socket === this.socket) {
                        this.becomeReady();
                    }
                })
                .catch(() => {
                    if (socket === this.socket) {
                        this.reconnectNow();
                    }
                });
        };
        socket.onmessage = (event: MessageEvent<unknown>) => {
            const message = parseMessage(event.data);

            if (message) {
                this.receive(message);
            }
        };
        socket.onclose = (event) => {
            this.handleClose(event.code);
        };
    }

    private becomeReady(): void {
        clearTimeout(this.connectTimer);
        this.attempt = 0;
        this.setStatus("ready");
        this.heartbeatTimer = setInterval(() => {
            this.probe(webappSocketTimings.replyMilliseconds);
        }, webappSocketTimings.heartbeatMilliseconds);
    }

    private receive(message: WebappSocketMessage): void {
        if (message.type === webappSocketReplyType) {
            const reply =
                message.id === undefined
                    ? undefined
                    : this.replies.get(message.id);

            if (reply && message.id !== undefined) {
                clearTimeout(reply.timer);
                this.replies.delete(message.id);
                reply.resolve(message.data);
            }

            return;
        }

        const schema = Object.hasOwn(this.protocol.events, message.type)
            ? this.protocol.events[message.type]
            : undefined;

        if (schema && Check(schema, message.data)) {
            for (const listener of this.listeners.get(message.type) ?? []) {
                listener(message.data);
            }
        }
    }

    private probe(timeoutMilliseconds: number): void {
        const socket = this.socket;

        this.call("ping", {}, timeoutMilliseconds).catch(() => {
            if (socket === this.socket) {
                this.reconnectNow();
            }
        });
    }

    private handleClose(code: number): void {
        this.dropSocket();

        if (code === webappSocketCloseCodes.forbidden) {
            this.finish("forbidden");
            return;
        }

        if (code === webappSocketCloseCodes.unauthorized) {
            this.token = undefined;
        }

        this.retryLater();
    }

    private reconnectNow(): void {
        this.dropSocket();

        if (!this.isStopped) {
            void this.connect();
        }
    }

    private retryLater(): void {
        if (this.isStopped) {
            return;
        }

        const backoff = 2 ** this.attempt;
        const jitter = (1 + this.random()) / 2;
        const delay = Math.min(
            webappSocketTimings.maxRetryMilliseconds,
            webappSocketTimings.firstRetryMilliseconds * backoff,
        );

        this.attempt += 1;
        this.setStatus("waiting");
        this.retryTimer = setTimeout(() => {
            void this.connect();
        }, delay * jitter);
    }

    private finish(status: "expired" | "forbidden"): void {
        this.isStopped = true;
        this.setStatus(status);
    }

    private dropSocket(): void {
        const socket = this.socket;

        clearTimeout(this.connectTimer);
        clearInterval(this.heartbeatTimer);

        for (const reply of this.replies.values()) {
            clearTimeout(reply.timer);
            reply.reject(new Error("The socket closed"));
        }

        this.replies.clear();
        this.socket = undefined;

        if (socket) {
            socket.onopen = null;
            socket.onmessage = null;
            socket.onclose = null;

            if (socket.readyState <= openState) {
                socket.close();
            }
        }
    }

    private setStatus(status: WebappSocketStatus): void {
        if (status !== this.status) {
            this.status = status;
            this.onStatus(status);
        }
    }
}

function parseMessage(data: unknown): WebappSocketMessage | undefined {
    if (typeof data !== "string") {
        return undefined;
    }

    try {
        const message: unknown = JSON.parse(data);

        return Check(webappSocketMessageSchema, message) ? message : undefined;
    } catch {
        return undefined;
    }
}
