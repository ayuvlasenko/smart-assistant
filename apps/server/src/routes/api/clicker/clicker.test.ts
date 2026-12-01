import { FastifyInstance, FastifyServerOptions } from "fastify";
import { Redis } from "ioredis";
import assert from "node:assert/strict";
import { once } from "node:events";
import { describe, it, TestContext } from "node:test";
import { Env } from "../../../env.js";
import { adminGrant } from "../../../plugins/app/access/access-service.js";
import { BotsRegistry } from "../../../plugins/app/bots/bots-registry.js";
import {
    clickerModule,
    clickerPlayGrant,
} from "../../../plugins/app/clicker/clicker-handlers.js";
import { UsersService } from "../../../plugins/app/users/users-service.js";
import { WebappSessions } from "../../../plugins/app/webapp/webapp-sessions.js";
import {
    webappSocketCloseCodes,
    webappSocketMessageBudget,
    WebappSocketTimeouts,
} from "../../../plugins/app/webapp/webapp-socket-connection.js";
import { valkeyKeyPrefixOf } from "../../../plugins/external/kv-valkey.js";
import { buildTestApp } from "../../../test/helper.js";
import { createLoggerCollector } from "../../../test/logger-collector.js";
import { setTestBotModules } from "../../../test/telegram-bot-service-helper.js";
import { testTelegramBotId } from "../../../test/telegram-fixtures.js";
import { deleteKeysByPrefix } from "../../../test/valkey.js";
import { buildWebappInitData } from "../../../test/webapp-fixtures.js";

interface ClickerTestAppOptions {
    modules?: string[];
    timeouts?: Partial<WebappSocketTimeouts>;
    logger?: FastifyServerOptions["logger"];
}

interface ClickerTestApp {
    app: FastifyInstance;
    connect: () => Promise<WebSocket>;
    openSession: (telegramUserId: number, grants?: string[]) => Promise<string>;
}

void describe("GET /api/clicker/socket", () => {
    void it("answers ready to the token of a player and pong to every ping", async (t) => {
        const { connect, openSession } = await buildClickerApp(t);
        const token = await openSession(987655401, [clickerPlayGrant]);
        const socket = await connect();

        assert.deepEqual(await exchange(socket, { type: "auth", token }), {
            type: "ready",
        });

        const before = Date.now();
        const pong = await exchange(socket, { type: "ping", id: 7 });

        assert.deepEqual(pong, { type: "pong", id: 7, time: pong.time });
        assert.ok(pong.time >= before && pong.time <= Date.now());
    });

    void it("closes with 4401 for a token it does not know", async (t) => {
        const { connect } = await buildClickerApp(t);
        const socket = await connect();

        send(socket, { type: "auth", token: `1.${"a".repeat(43)}` });

        assert.equal(
            await closeCodeOf(socket),
            webappSocketCloseCodes.unauthorized,
        );
    });

    void it("closes with 4403 for a user without the play grant", async (t) => {
        const { connect, openSession } = await buildClickerApp(t);
        const token = await openSession(987655402);
        const socket = await connect();

        send(socket, { type: "auth", token });

        assert.equal(
            await closeCodeOf(socket),
            webappSocketCloseCodes.forbidden,
        );
    });

    void it("closes with 4403 for an admin of a bot without the clicker module", async (t) => {
        const { connect, openSession } = await buildClickerApp(t, {
            modules: [],
        });
        const token = await openSession(987655403, [adminGrant]);
        const socket = await connect();

        send(socket, { type: "auth", token });

        assert.equal(
            await closeCodeOf(socket),
            webappSocketCloseCodes.forbidden,
        );
    });

    void it("closes with 4403 on the ping after the bot turns the clicker off", async (t) => {
        const { app, connect, openSession } = await buildClickerApp(t, {
            timeouts: { accessCheckMilliseconds: 0 },
        });
        const token = await openSession(987655404, [clickerPlayGrant]);
        const socket = await connect();

        await exchange(socket, { type: "auth", token });
        await setTestBotModules(
            app,
            app.getDecorator<BotsRegistry>("botsRegistry").rootId,
            [],
        );
        send(socket, { type: "ping" });

        assert.equal(
            await closeCodeOf(socket),
            webappSocketCloseCodes.forbidden,
        );
    });

    void it("closes with 4401 on the ping after the session is gone", async (t) => {
        const { app, connect, openSession } = await buildClickerApp(t, {
            timeouts: { accessCheckMilliseconds: 0 },
        });
        const token = await openSession(987655405, [clickerPlayGrant]);
        const socket = await connect();

        await exchange(socket, { type: "auth", token });
        await deleteKeysByPrefix(
            app.getDecorator<Redis>("valkey"),
            valkeyKeyPrefixOf(app.getDecorator<Env>("config").RESOURCE_NAME),
        );
        send(socket, { type: "ping" });

        assert.equal(
            await closeCodeOf(socket),
            webappSocketCloseCodes.unauthorized,
        );
    });

    void it("answers a ping without a new access check for 10 s after the last one", async (t) => {
        const { app, connect, openSession } = await buildClickerApp(t);
        const token = await openSession(987655409, [clickerPlayGrant]);
        const socket = await connect();

        await exchange(socket, { type: "auth", token });
        await setTestBotModules(
            app,
            app.getDecorator<BotsRegistry>("botsRegistry").rootId,
            [],
        );

        assert.equal(
            (await exchange(socket, { type: "ping", id: 1 })).type,
            "pong",
        );
    });

    void it("closes with 4429 when a socket sends more messages than its budget", async (t) => {
        const { connect, openSession } = await buildClickerApp(t);
        const token = await openSession(987655410, [clickerPlayGrant]);
        const socket = await connect();
        let pongs = 0;

        await exchange(socket, { type: "auth", token });
        socket.addEventListener("message", () => {
            pongs += 1;
        });

        for (let id = 0; id < webappSocketMessageBudget.burst * 3; id += 1) {
            send(socket, { type: "ping", id });
        }

        assert.equal(
            await closeCodeOf(socket),
            webappSocketCloseCodes.tooManyMessages,
        );
        assert.ok(pongs <= webappSocketMessageBudget.burst);
    });

    void it("closes with 4401 when a ping comes before the token", async (t) => {
        const { connect } = await buildClickerApp(t);
        const socket = await connect();

        send(socket, { type: "ping" });

        assert.equal(
            await closeCodeOf(socket),
            webappSocketCloseCodes.unauthorized,
        );
    });

    void it("closes with 4401 when no token comes in time", async (t) => {
        const { connect } = await buildClickerApp(t, {
            timeouts: { authMilliseconds: 50 },
        });
        const socket = await connect();

        assert.equal(
            await closeCodeOf(socket),
            webappSocketCloseCodes.unauthorized,
        );
    });

    void it("closes with 4408 when a player sends nothing for the idle time", async (t) => {
        const { connect, openSession } = await buildClickerApp(t, {
            timeouts: { idleMilliseconds: 100 },
        });
        const token = await openSession(987655406, [clickerPlayGrant]);
        const socket = await connect();

        await exchange(socket, { type: "auth", token });

        assert.equal(await closeCodeOf(socket), webappSocketCloseCodes.idle);
    });

    void it("closes with 4400 for a message it can't read", async (t) => {
        const { connect } = await buildClickerApp(t);
        const socket = await connect();

        socket.send("not json");

        assert.equal(
            await closeCodeOf(socket),
            webappSocketCloseCodes.badMessage,
        );
    });

    void it("closes with 4400 for a second token", async (t) => {
        const { connect, openSession } = await buildClickerApp(t);
        const token = await openSession(987655407, [clickerPlayGrant]);
        const socket = await connect();

        await exchange(socket, { type: "auth", token });
        send(socket, { type: "auth", token });

        assert.equal(
            await closeCodeOf(socket),
            webappSocketCloseCodes.badMessage,
        );
    });

    void it("logs the close of a socket with its user and without the token", async (t) => {
        const logs = createLoggerCollector();
        const { connect, openSession } = await buildClickerApp(t, {
            logger: logs.logger,
        });
        const token = await openSession(987655408, [clickerPlayGrant]);
        const socket = await connect();

        await exchange(socket, { type: "auth", token });
        socket.close(1000);
        await closeCodeOf(socket);
        await waitFor(() =>
            logs
                .readEntries()
                .some((entry) => entry.msg === "Webapp socket closed"),
        );

        const closed = logs
            .readEntries()
            .find((entry) => entry.msg === "Webapp socket closed");

        assert.ok(closed);
        assert.equal(closed.code, 1000);
        assert.ok(closed.userId);
        assert.ok(!JSON.stringify(logs.readEntries()).includes(token));
    });
});

async function buildClickerApp(
    t: TestContext,
    { modules = [clickerModule], timeouts, logger }: ClickerTestAppOptions = {},
): Promise<ClickerTestApp> {
    const { app } = await buildTestApp({
        t,
        logger,
        webappSocketTimeouts: timeouts,
    });
    const sessions = app.getDecorator<WebappSessions>("webappSessions");
    const address = await app.listen({ host: "127.0.0.1", port: 0 });

    await setTestBotModules(
        app,
        app.getDecorator<BotsRegistry>("botsRegistry").rootId,
        modules,
    );

    return {
        app,
        connect: async () => {
            const socket = new WebSocket(
                `${address.replace("http", "ws")}/api/clicker/socket`,
            );

            t.after(() => {
                socket.close();
            });
            await once(socket, "open");

            return socket;
        },
        openSession: async (telegramUserId, grants = []) => {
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

            return token;
        },
    };
}

function send(socket: WebSocket, message: unknown): void {
    socket.send(JSON.stringify(message));
}

async function exchange(
    socket: WebSocket,
    message: unknown,
): Promise<{ type: string; id?: number; time: number }> {
    const answer = Promise.race([
        once(socket, "message"),
        once(socket, "close").then(() => {
            throw new Error("The socket closed before it answered");
        }),
    ]);

    send(socket, message);

    const [event] = (await answer) as [MessageEvent<string>];

    return JSON.parse(event.data) as {
        type: string;
        id?: number;
        time: number;
    };
}

async function closeCodeOf(socket: WebSocket): Promise<number> {
    if (socket.readyState === socket.CLOSED) {
        throw new Error("The socket is closed already");
    }

    const [event] = (await once(socket, "close")) as [CloseEvent];

    return event.code;
}

async function waitFor(condition: () => boolean): Promise<void> {
    const deadline = Date.now() + 2_000;

    while (!condition()) {
        if (Date.now() > deadline) {
            throw new Error("The condition stayed false for 2 s");
        }

        await new Promise((resolve) => {
            setTimeout(resolve, 10);
        });
    }
}
