import * as v from "valibot";
import { SessionRefusedError } from "./clicker-session.ts";

export type ClickerSocketStatus =
    "connecting" | "ready" | "waiting" | "expired" | "forbidden";

export interface ClickerPong {
    roundTripMilliseconds: number;
    serverTime: number;
}

export interface ClickerSocketOptions {
    url: string;
    openSession: () => Promise<string>;
    onStatus: (status: ClickerSocketStatus) => void;
    createSocket?: (url: string) => WebSocket;
    random?: () => number;
}

interface PendingPing {
    sentAt: number;
    timer: ReturnType<typeof setTimeout>;
    resolve: (pong: ClickerPong) => void;
    reject: (err: Error) => void;
}

type ServerMessage = v.InferOutput<typeof serverMessageSchema>;

export const clickerSocketTimings = {
    connectMilliseconds: 8_000,
    heartbeatMilliseconds: 25_000,
    pongMilliseconds: 5_000,
    resumePongMilliseconds: 1_500,
    firstRetryMilliseconds: 500,
    maxRetryMilliseconds: 10_000,
} as const;

const serverMessageSchema = v.variant("type", [
    v.object({ type: v.literal("ready") }),
    v.object({
        type: v.literal("pong"),
        id: v.optional(v.number()),
        time: v.number(),
    }),
]);
const serverMessageTextSchema = v.pipe(
    v.string(),
    v.parseJson(),
    serverMessageSchema,
);
const unauthorizedCloseCode = 4401;
const forbiddenCloseCode = 4403;
const openState = 1;

export class ClickerSocket {
    private readonly url: string;
    private readonly openSession: () => Promise<string>;
    private readonly onStatus: (status: ClickerSocketStatus) => void;
    private readonly createSocket: (url: string) => WebSocket;
    private readonly random: () => number;
    private readonly pings = new Map<number, PendingPing>();
    private status: ClickerSocketStatus = "waiting";
    private socket: WebSocket | undefined;
    private token: string | undefined;
    private attempt = 0;
    private lastPingId = 0;
    private isStopped = true;
    private retryTimer: ReturnType<typeof setTimeout> | undefined;
    private connectTimer: ReturnType<typeof setTimeout> | undefined;
    private heartbeatTimer: ReturnType<typeof setInterval> | undefined;

    constructor({
        url,
        openSession,
        onStatus,
        createSocket = (socketUrl) => new WebSocket(socketUrl),
        random = Math.random,
    }: ClickerSocketOptions) {
        this.url = url;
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
            this.probe(clickerSocketTimings.resumePongMilliseconds);
        }
    }

    ping(
        timeoutMilliseconds: number = clickerSocketTimings.pongMilliseconds,
    ): Promise<ClickerPong> {
        const socket = this.socket;

        if (this.status !== "ready" || !socket) {
            return Promise.reject(new Error("The socket is not ready"));
        }

        this.lastPingId += 1;

        const id = this.lastPingId;

        return new Promise((resolve, reject) => {
            this.pings.set(id, {
                sentAt: Date.now(),
                timer: setTimeout(() => {
                    this.pings.delete(id);
                    reject(new Error("The server did not answer the ping"));
                }, timeoutMilliseconds),
                resolve,
                reject,
            });
            socket.send(JSON.stringify({ type: "ping", id }));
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
        }, clickerSocketTimings.connectMilliseconds);
        socket.onopen = () => {
            socket.send(JSON.stringify({ type: "auth", token }));
        };
        socket.onmessage = (event: MessageEvent<unknown>) => {
            const message = v.safeParse(serverMessageTextSchema, event.data);

            if (message.success) {
                this.receive(message.output);
            }
        };
        socket.onclose = (event) => {
            this.handleClose(event.code);
        };
    }

    private receive(message: ServerMessage): void {
        if (message.type === "ready") {
            clearTimeout(this.connectTimer);
            this.attempt = 0;
            this.setStatus("ready");
            this.heartbeatTimer = setInterval(() => {
                this.probe(clickerSocketTimings.pongMilliseconds);
            }, clickerSocketTimings.heartbeatMilliseconds);
            return;
        }

        const ping =
            message.id === undefined ? undefined : this.pings.get(message.id);

        if (ping && message.id !== undefined) {
            clearTimeout(ping.timer);
            this.pings.delete(message.id);
            ping.resolve({
                roundTripMilliseconds: Date.now() - ping.sentAt,
                serverTime: message.time,
            });
        }
    }

    private probe(timeoutMilliseconds: number): void {
        const socket = this.socket;

        this.ping(timeoutMilliseconds).catch(() => {
            if (socket === this.socket) {
                this.reconnectNow();
            }
        });
    }

    private handleClose(code: number): void {
        this.dropSocket();

        if (code === forbiddenCloseCode) {
            this.finish("forbidden");
            return;
        }

        if (code === unauthorizedCloseCode) {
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
            clickerSocketTimings.maxRetryMilliseconds,
            clickerSocketTimings.firstRetryMilliseconds * backoff,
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

        for (const ping of this.pings.values()) {
            clearTimeout(ping.timer);
            ping.reject(new Error("The socket closed"));
        }

        this.pings.clear();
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

    private setStatus(status: ClickerSocketStatus): void {
        if (status !== this.status) {
            this.status = status;
            this.onStatus(status);
        }
    }
}
