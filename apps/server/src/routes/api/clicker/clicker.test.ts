import { FastifyInstance, FastifyServerOptions } from "fastify";
import { Redis } from "ioredis";
import assert from "node:assert/strict";
import { describe, it, TestContext } from "node:test";
import { webappSocketCloseCodes } from "webapp-protocol/webapp-socket-protocol";
import { Env } from "../../../env.js";
import { adminGrant } from "../../../plugins/app/access/access-service.js";
import { BotsRegistry } from "../../../plugins/app/bots/bots-registry.js";
import {
    clickerModule,
    clickerPlayGrant,
} from "../../../plugins/app/clicker/clicker-handlers.js";
import {
    webappSocketMessageBudget,
    WebappSocketTimeouts,
} from "../../../plugins/app/webapp/webapp-socket-connection.js";
import { valkeyKeyPrefixOf } from "../../../plugins/external/kv-valkey.js";
import { buildTestApp } from "../../../test/helper.js";
import { createLoggerCollector } from "../../../test/logger-collector.js";
import { setTestBotModules } from "../../../test/telegram-bot-service-helper.js";
import { deleteKeysByPrefix } from "../../../test/valkey.js";
import {
    authOf,
    closeCodeOfWebappSocket as closeCodeOf,
    exchangeWithWebappSocket as exchange,
    listenForWebappSockets,
    openWebappTestSession,
    pingOf,
    sendToWebappSocket as send,
} from "../../../test/webapp-socket-helper.js";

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
    void it("answers the token of a player and every ping with a reply", async (t) => {
        const { connect, openSession } = await buildClickerApp(t);
        const token = await openSession(987655401, [clickerPlayGrant]);
        const socket = await connect();

        assert.deepEqual(await exchange(socket, authOf(token)), {
            type: "reply",
            id: 0,
            data: {},
        });

        const before = Date.now();
        const pong = await exchange(socket, pingOf(7));
        const { time } = pong.data as { time: number };

        assert.deepEqual(pong, { type: "reply", id: 7, data: { time } });
        assert.ok(time >= before && time <= Date.now());
    });

    void it("answers the time request of a player", async (t) => {
        const { connect, openSession } = await buildClickerApp(t);
        const token = await openSession(987655411, [clickerPlayGrant]);
        const socket = await connect();

        await exchange(socket, authOf(token));

        const before = Date.now();
        const answer = await exchange(socket, {
            type: "time",
            id: 3,
            data: {},
        });
        const { time } = answer.data as { time: number };

        assert.deepEqual(answer, { type: "reply", id: 3, data: { time } });
        assert.ok(time >= before && time <= Date.now());
    });

    void it("closes with 4401 for a token it does not know", async (t) => {
        const { connect } = await buildClickerApp(t);
        const socket = await connect();

        send(socket, authOf(`1.${"a".repeat(43)}`));

        assert.equal(
            await closeCodeOf(socket),
            webappSocketCloseCodes.unauthorized,
        );
    });

    void it("closes with 4403 for a user without the play grant", async (t) => {
        const { connect, openSession } = await buildClickerApp(t);
        const token = await openSession(987655402);
        const socket = await connect();

        send(socket, authOf(token));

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

        send(socket, authOf(token));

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

        await exchange(socket, authOf(token));
        await setTestBotModules(
            app,
            app.getDecorator<BotsRegistry>("botsRegistry").rootId,
            [],
        );
        send(socket, pingOf(1));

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

        await exchange(socket, authOf(token));
        await deleteKeysByPrefix(
            app.getDecorator<Redis>("valkey"),
            valkeyKeyPrefixOf(app.getDecorator<Env>("config").RESOURCE_NAME),
        );
        send(socket, pingOf(1));

        assert.equal(
            await closeCodeOf(socket),
            webappSocketCloseCodes.unauthorized,
        );
    });

    void it("answers a ping without a new access check for 10 s after the last one", async (t) => {
        const { app, connect, openSession } = await buildClickerApp(t);
        const token = await openSession(987655409, [clickerPlayGrant]);
        const socket = await connect();

        await exchange(socket, authOf(token));
        await setTestBotModules(
            app,
            app.getDecorator<BotsRegistry>("botsRegistry").rootId,
            [],
        );

        assert.equal((await exchange(socket, pingOf(1))).type, "reply");
    });

    void it("closes with 4429 when a socket sends more messages than its budget", async (t) => {
        const { connect, openSession } = await buildClickerApp(t);
        const token = await openSession(987655410, [clickerPlayGrant]);
        const socket = await connect();
        let pongs = 0;

        await exchange(socket, authOf(token));
        socket.addEventListener("message", () => {
            pongs += 1;
        });

        for (let id = 0; id < webappSocketMessageBudget.burst * 3; id += 1) {
            send(socket, pingOf(id));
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

        send(socket, pingOf(1));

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

        await exchange(socket, authOf(token));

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

        await exchange(socket, authOf(token));
        send(socket, authOf(token));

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

        await exchange(socket, authOf(token));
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
    const connect = await listenForWebappSockets(t, app, "/api/clicker/socket");

    await setTestBotModules(
        app,
        app.getDecorator<BotsRegistry>("botsRegistry").rootId,
        modules,
    );

    return {
        app,
        connect,
        openSession: async (telegramUserId, grants) =>
            (await openWebappTestSession(app, telegramUserId, grants)).token,
    };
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
