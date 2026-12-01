import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import {
    FastifyBaseLogger,
    FastifyInstance,
    FastifyPluginOptions,
} from "fastify";
import fp from "fastify-plugin";
import { Redis } from "ioredis";
import { ObjectId } from "mongodb";
import {
    listReservedWebappSocketTypes,
    WebappSocketEventData,
    WebappSocketEventType,
    WebappSocketProtocol,
} from "webapp-protocol/webapp-socket-protocol";
import type { WebSocket } from "ws";
import { Env } from "../../../env.js";
import { valkeyKeyPrefixOf } from "../../external/kv-valkey.js";
import { AppLogger } from "../app-logger.js";
import { WebappSessions } from "./webapp-sessions.js";
import {
    WebappSocketApp,
    WebappSocketConnection,
    WebappSocketTimeouts,
} from "./webapp-socket-connection.js";

export interface WebappSocketsPluginOptions extends FastifyPluginOptions {
    webappSocketTimeouts?: Partial<WebappSocketTimeouts>;
}

const publishedEventSchema = Type.Object({
    app: Type.String(),
    userId: Type.String(),
    type: Type.String(),
    data: Type.Unknown(),
});

export class WebappSockets {
    private readonly connections = new Map<
        string,
        Set<WebappSocketConnection>
    >();
    private readonly checkedApps = new WeakSet<object>();
    private readonly sessions: WebappSessions;
    private readonly publisher: Redis;
    private readonly channel: string;
    private readonly log: FastifyBaseLogger;
    private readonly timeouts: WebappSocketTimeouts;

    constructor(
        sessions: WebappSessions,
        publisher: Redis,
        channel: string,
        log: FastifyBaseLogger,
        timeouts: Partial<WebappSocketTimeouts> = {},
    ) {
        this.sessions = sessions;
        this.publisher = publisher;
        this.channel = channel;
        this.log = log;
        this.timeouts = {
            authMilliseconds: timeouts.authMilliseconds ?? 5_000,
            idleMilliseconds: timeouts.idleMilliseconds ?? 60_000,
            accessCheckMilliseconds: timeouts.accessCheckMilliseconds ?? 10_000,
        };
    }

    accept<P extends WebappSocketProtocol>(
        socket: WebSocket,
        app: WebappSocketApp<P>,
        log: FastifyBaseLogger,
    ): void {
        this.check(app.protocol);

        const name = app.protocol.name;

        new WebappSocketConnection(
            socket,
            this.sessions,
            app as unknown as WebappSocketApp,
            log,
            this.timeouts,
            {
                opened: (connection, user) => {
                    this.remember(name, user._id.toHexString(), connection);
                },
                closed: (connection, user) => {
                    this.forget(name, user._id.toHexString(), connection);
                },
            },
        ).listen();
    }

    async publish<
        P extends WebappSocketProtocol,
        K extends WebappSocketEventType<P>,
    >(
        protocol: P,
        userId: ObjectId,
        type: K,
        data: WebappSocketEventData<P, K>,
    ): Promise<void> {
        await this.publisher.publish(
            this.channel,
            JSON.stringify({
                app: protocol.name,
                userId: userId.toHexString(),
                type,
                data,
            }),
        );
    }

    deliver(text: string): void {
        const event = parsePublishedEvent(text);

        if (!event) {
            this.log.warn("Webapp socket event was not read");
            return;
        }

        const connections = this.connections.get(
            keyOf(event.app, event.userId),
        );

        for (const connection of connections ?? []) {
            connection.deliver(event.type, event.data);
        }
    }

    private check(protocol: WebappSocketProtocol): void {
        if (this.checkedApps.has(protocol)) {
            return;
        }

        const reserved = listReservedWebappSocketTypes(protocol);

        if (reserved.length) {
            throw new Error(
                `Webapp socket protocol "${protocol.name}" uses the reserved types ${reserved.join(", ")}`,
            );
        }

        this.checkedApps.add(protocol);
    }

    private remember(
        app: string,
        userId: string,
        connection: WebappSocketConnection,
    ): void {
        const key = keyOf(app, userId);
        const connections = this.connections.get(key) ?? new Set();

        this.connections.set(key, connections);
        connections.add(connection);
    }

    private forget(
        app: string,
        userId: string,
        connection: WebappSocketConnection,
    ): void {
        const key = keyOf(app, userId);
        const connections = this.connections.get(key);

        connections?.delete(connection);

        if (connections?.size === 0) {
            this.connections.delete(key);
        }
    }
}

function keyOf(app: string, userId: string): string {
    return `${app}:${userId}`;
}

function parsePublishedEvent(
    text: string,
): { app: string; userId: string; type: string; data: unknown } | undefined {
    try {
        const event: unknown = JSON.parse(text);

        return Value.Check(publishedEventSchema, event) ? event : undefined;
    } catch {
        return undefined;
    }
}

export default fp(
    async function (
        fastify: FastifyInstance,
        opts: WebappSocketsPluginOptions,
    ) {
        const valkey = fastify.getDecorator<Redis>("valkey");
        const channel = `${valkeyKeyPrefixOf(
            fastify.getDecorator<Env>("config").RESOURCE_NAME,
        )}webapp:sockets`;
        const subscriber = valkey.duplicate();
        const webappSockets = new WebappSockets(
            fastify.getDecorator<WebappSessions>("webappSessions"),
            valkey,
            channel,
            fastify
                .getDecorator<AppLogger>("appLogger")
                .child({ module: "webapp" }),
            opts.webappSocketTimeouts,
        );

        subscriber.on("error", (err) => {
            fastify.log.warn({ err }, "Valkey subscriber connection error");
        });
        subscriber.on("message", (_channel, text) => {
            webappSockets.deliver(text);
        });

        try {
            await subscriber.connect();
            await subscriber.subscribe(channel);
        } catch (err) {
            subscriber.disconnect();
            throw err;
        }

        fastify.addHook("onClose", () => {
            subscriber.disconnect();
        });
        fastify.decorate("webappSockets", webappSockets);
    },
    {
        name: "webapp-sockets",
        dependencies: [
            "@fastify/env",
            "app-logger",
            "valkey",
            "webapp-sessions",
        ],
    },
);
