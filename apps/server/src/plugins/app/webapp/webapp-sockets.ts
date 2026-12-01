import { FastifyInstance, FastifyPluginOptions } from "fastify";
import fp from "fastify-plugin";
import type { WebSocket } from "ws";
import { WebappSessions } from "./webapp-sessions.js";
import {
    WebappSocketConnection,
    WebappSocketRoute,
    WebappSocketTimeouts,
} from "./webapp-socket-connection.js";

export interface WebappSocketsPluginOptions extends FastifyPluginOptions {
    webappSocketTimeouts?: Partial<WebappSocketTimeouts>;
}

export class WebappSockets {
    private readonly sessions: WebappSessions;
    private readonly timeouts: WebappSocketTimeouts;

    constructor(
        sessions: WebappSessions,
        timeouts: Partial<WebappSocketTimeouts> = {},
    ) {
        this.sessions = sessions;
        this.timeouts = {
            authMilliseconds: timeouts.authMilliseconds ?? 5_000,
            idleMilliseconds: timeouts.idleMilliseconds ?? 60_000,
            accessCheckMilliseconds: timeouts.accessCheckMilliseconds ?? 10_000,
        };
    }

    accept(socket: WebSocket, route: WebappSocketRoute): void {
        new WebappSocketConnection(
            socket,
            this.sessions,
            route,
            this.timeouts,
        ).listen();
    }
}

export default fp(
    async function (
        fastify: FastifyInstance,
        opts: WebappSocketsPluginOptions,
    ) {
        fastify.decorate(
            "webappSockets",
            new WebappSockets(
                fastify.getDecorator<WebappSessions>("webappSessions"),
                opts.webappSocketTimeouts,
            ),
        );
    },
    {
        name: "webapp-sockets",
        dependencies: ["webapp-sessions"],
    },
);
