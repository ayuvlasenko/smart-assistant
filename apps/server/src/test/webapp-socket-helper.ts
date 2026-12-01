import { FastifyInstance } from "fastify";
import assert from "node:assert/strict";
import { once } from "node:events";
import { TestContext } from "node:test";
import { WebappSocketMessage } from "webapp-protocol/webapp-socket-protocol";
import { UserEntity } from "../plugins/app/users/user-entity.js";
import { UsersService } from "../plugins/app/users/users-service.js";
import { WebappSessions } from "../plugins/app/webapp/webapp-sessions.js";
import { testTelegramBotId } from "./telegram-fixtures.js";
import { buildWebappInitData } from "./webapp-fixtures.js";

export interface WebappTestSession {
    token: string;
    user: UserEntity;
}

export interface WebappSocketInbox {
    next: () => Promise<WebappSocketMessage>;
}

export async function listenForWebappSockets(
    t: TestContext,
    app: FastifyInstance,
    path: string,
): Promise<() => Promise<WebSocket>> {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });

    return async () => {
        const socket = new WebSocket(`${address.replace("http", "ws")}${path}`);

        t.after(() => {
            socket.close();
        });
        await once(socket, "open");

        return socket;
    };
}

export async function openWebappTestSession(
    app: FastifyInstance,
    telegramUserId: number,
    grants: string[] = [],
): Promise<WebappTestSession> {
    const sessions = app.getDecorator<WebappSessions>("webappSessions");
    const token = await sessions.open(
        testTelegramBotId,
        buildWebappInitData({
            user: { id: telegramUserId, first_name: "Ann" },
        }),
    );
    const user = token ? await sessions.find(token) : undefined;

    assert.ok(token);
    assert.ok(user);

    if (grants.length) {
        await app
            .getDecorator<UsersService>("usersService")
            .grantAccess(user._id, grants);
    }

    return { token, user };
}

export function authOf(token: string): WebappSocketMessage {
    return { type: "auth", id: 0, data: { token } };
}

export function pingOf(id: number): WebappSocketMessage {
    return { type: "ping", id, data: {} };
}

export function sendToWebappSocket(socket: WebSocket, message: unknown): void {
    socket.send(JSON.stringify(message));
}

export async function readFromWebappSocket(
    socket: WebSocket,
): Promise<WebappSocketMessage> {
    const [event] = (await Promise.race([
        once(socket, "message"),
        once(socket, "close").then(() => {
            throw new Error("The socket closed before it sent a message");
        }),
    ])) as [MessageEvent<string>];

    return JSON.parse(event.data) as WebappSocketMessage;
}

export async function exchangeWithWebappSocket(
    socket: WebSocket,
    message: unknown,
): Promise<WebappSocketMessage> {
    const answer = readFromWebappSocket(socket);

    sendToWebappSocket(socket, message);

    return answer;
}

export async function closeCodeOfWebappSocket(
    socket: WebSocket,
): Promise<number> {
    if (socket.readyState === socket.CLOSED) {
        throw new Error("The socket is closed already");
    }

    const [event] = (await once(socket, "close")) as [CloseEvent];

    return event.code;
}

export function collectFromWebappSocket(socket: WebSocket): WebappSocketInbox {
    const messages: WebappSocketMessage[] = [];
    const waiters: ((message: WebappSocketMessage) => void)[] = [];

    socket.addEventListener("message", (event: MessageEvent<string>) => {
        const message = JSON.parse(event.data) as WebappSocketMessage;
        const waiter = waiters.shift();

        if (waiter) {
            waiter(message);
        } else {
            messages.push(message);
        }
    });

    return {
        next: () => {
            const message = messages.shift();

            return message
                ? Promise.resolve(message)
                : Promise.race([
                      new Promise<WebappSocketMessage>((resolve) => {
                          waiters.push(resolve);
                      }),
                      once(socket, "close").then(() => {
                          throw new Error(
                              "The socket closed before it sent a message",
                          );
                      }),
                  ]);
        },
    };
}
