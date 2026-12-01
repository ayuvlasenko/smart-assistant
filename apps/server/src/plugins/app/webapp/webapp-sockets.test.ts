import { Type } from "@sinclair/typebox";
import { FastifyPluginAsync } from "fastify";
import { Redis } from "ioredis";
import assert from "node:assert/strict";
import { describe, it, TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import {
    webappSocketCloseCodes,
    WebappSocketProtocol,
} from "webapp-protocol/webapp-socket-protocol";
import { Env } from "../../../env.js";
import { buildTestApp } from "../../../test/helper.js";
import { deleteKeysByPrefix } from "../../../test/valkey.js";
import {
    authOf,
    closeCodeOfWebappSocket,
    collectFromWebappSocket,
    listenForWebappSockets,
    openWebappTestSession,
    sendToWebappSocket,
} from "../../../test/webapp-socket-helper.js";
import { valkeyKeyPrefixOf } from "../../external/kv-valkey.js";
import {
    WebappSocketApp,
    WebappSocketTimeouts,
} from "./webapp-socket-connection.js";
import { WebappSockets } from "./webapp-sockets.js";

const probeProtocol = {
    name: "probe",
    requests: {
        echo: {
            data: Type.Object({ text: Type.String() }),
            reply: Type.Object({ text: Type.String(), userId: Type.String() }),
        },
        note: { data: Type.Object({ text: Type.String() }) },
    },
    events: {
        noted: Type.Object({ text: Type.String() }),
        hello: Type.Object({ from: Type.String() }),
    },
} satisfies WebappSocketProtocol;

interface ProbeState {
    isAllowed: boolean;
    calls: string[];
    guardGate?: Promise<void>;
    openGate?: Promise<void>;
}

void describe("WebappSockets", () => {
    void it("answers a request of the protocol with the reply of its handler", async (t) => {
        const { join } = await buildProbePod(t);
        const { socket, inbox, user } = await join(987655501);

        sendToWebappSocket(socket, {
            type: "echo",
            id: 5,
            data: { text: "tap" },
        });

        assert.deepEqual(await inbox.next(), {
            type: "reply",
            id: 5,
            data: { text: "tap", userId: user._id.toHexString() },
        });
    });

    void it("sends the events of a handler without a reply to its request", async (t) => {
        const { join } = await buildProbePod(t);
        const { socket, inbox } = await join(987655502);

        sendToWebappSocket(socket, { type: "note", data: { text: "first" } });
        sendToWebappSocket(socket, {
            type: "echo",
            id: 1,
            data: { text: "second" },
        });

        assert.deepEqual(await inbox.next(), {
            type: "noted",
            data: { text: "first" },
        });
        assert.equal((await inbox.next()).type, "reply");
    });

    void it("runs the open hook after the reply to the token and the close hook after the close", async (t) => {
        const { state, join } = await buildProbePod(t);
        const socket = await join(987655503, { skipHello: false });

        assert.deepEqual(await socket.inbox.next(), {
            type: "hello",
            data: { from: "open" },
        });
        assert.deepEqual(state.calls, ["open", "opened"]);

        socket.socket.close(1000);
        await closeCodeOfWebappSocket(socket.socket);
        await waitFor(() => state.calls.length === 3);

        assert.deepEqual(state.calls, ["open", "opened", "close"]);
    });

    void it("runs the close hook only after the open hook has ended", async (t) => {
        const { state, join } = await buildProbePod(t);
        const openGate = Promise.withResolvers<void>();

        state.openGate = openGate.promise;

        const { socket } = await join(987655504);

        socket.close(1000);
        await closeCodeOfWebappSocket(socket);
        await setTimeout(50);

        assert.deepEqual(state.calls, ["open"]);

        openGate.resolve();
        await waitFor(() => state.calls.length === 3);

        assert.deepEqual(state.calls, ["open", "opened", "close"]);
    });

    void it("runs the close hook after a socket loses its session", async (t) => {
        const { app, state, join } = await buildProbePod(t, {
            timeouts: { accessCheckMilliseconds: 0 },
        });
        const { socket } = await join(987655505);

        await deleteKeysByPrefix(
            app.getDecorator<Redis>("valkey"),
            `${valkeyKeyPrefixOf(app.getDecorator<Env>("config").RESOURCE_NAME)}telegram:`,
        );
        sendToWebappSocket(socket, {
            type: "echo",
            id: 1,
            data: { text: "tap" },
        });

        assert.equal(
            await closeCodeOfWebappSocket(socket),
            webappSocketCloseCodes.unauthorized,
        );
        await waitFor(() => state.calls.includes("close"));

        assert.deepEqual(state.calls, ["open", "opened", "close"]);
    });

    void it("opens nothing for a socket that closes while its token is checked", async (t) => {
        const { app, state, connect } = await buildProbePod(t);
        const guardGate = Promise.withResolvers<void>();
        const { token } = await openWebappTestSession(app, 987655506);
        const socket = await connect();

        state.guardGate = guardGate.promise;
        sendToWebappSocket(socket, authOf(token));
        await setTimeout(100);
        socket.close(1000);
        await closeCodeOfWebappSocket(socket);
        guardGate.resolve();
        await setTimeout(100);

        assert.deepEqual(state.calls, []);
    });

    void it("closes with 4400 for a request that the protocol does not have or that does not fit it", async (t) => {
        const { join } = await buildProbePod(t);

        for (const [index, message] of [
            { type: "unknown", id: 1, data: {} },
            { type: "constructor", id: 1, data: {} },
            { type: "echo", id: 1, data: { text: 5 } },
            { type: "echo", data: { text: "no id" } },
            { type: "note" },
        ].entries()) {
            const { socket } = await join(987655510 + index);

            sendToWebappSocket(socket, message);

            assert.equal(
                await closeCodeOfWebappSocket(socket),
                webappSocketCloseCodes.badMessage,
            );
        }
    });

    void it("delivers a published event to the sockets of its user on every pod of the resource", async (t) => {
        const first = await buildProbePod(t);
        const second = await buildProbePod(t, {
            resourceName: first.app.getDecorator<Env>("config").RESOURCE_NAME,
            databaseName: first.databaseName,
        });
        const ann = await second.join(987655521);
        const bob = await second.join(987655522);

        await first.webappSockets.publish(
            probeProtocol,
            ann.user._id,
            "hello",
            {
                from: "ann's pod",
            },
        );
        await first.webappSockets.publish(
            probeProtocol,
            bob.user._id,
            "hello",
            {
                from: "bob's pod",
            },
        );

        assert.deepEqual(await ann.inbox.next(), {
            type: "hello",
            data: { from: "ann's pod" },
        });
        assert.deepEqual(await bob.inbox.next(), {
            type: "hello",
            data: { from: "bob's pod" },
        });
    });

    void it("delivers no event of another resource or of another protocol", async (t) => {
        const pod = await buildProbePod(t);
        const stranger = await buildProbePod(t);
        const { inbox, user } = await pod.join(987655531);

        await stranger.webappSockets.publish(probeProtocol, user._id, "hello", {
            from: "another resource",
        });
        await pod.webappSockets.publish(
            { ...probeProtocol, name: "other" },
            user._id,
            "hello",
            { from: "another protocol" },
        );
        await pod.webappSockets.publish(probeProtocol, user._id, "hello", {
            from: "this resource",
        });

        assert.deepEqual(await inbox.next(), {
            type: "hello",
            data: { from: "this resource" },
        });
    });

    void it("checks the access again before it delivers an event", async (t) => {
        const { state, webappSockets, join } = await buildProbePod(t, {
            timeouts: { accessCheckMilliseconds: 0 },
        });
        const { socket, user } = await join(987655541);

        state.isAllowed = false;
        await webappSockets.publish(probeProtocol, user._id, "hello", {
            from: "a pod",
        });

        assert.equal(
            await closeCodeOfWebappSocket(socket),
            webappSocketCloseCodes.forbidden,
        );
    });

    void it("closes a silent socket with 4408 while events go to it", async (t) => {
        const { webappSockets, join } = await buildProbePod(t, {
            timeouts: { idleMilliseconds: 150 },
        });
        const { socket, user } = await join(987655551);
        const closed = closeCodeOfWebappSocket(socket);
        let closeCode: number | undefined;

        void closed.then((code) => {
            closeCode = code;
        });

        for (let event = 0; event < 12; event += 1) {
            await setTimeout(50);
            await webappSockets.publish(probeProtocol, user._id, "hello", {
                from: "a pod",
            });
        }

        assert.equal(closeCode, webappSocketCloseCodes.idle);
    });

    void it("refuses a protocol that uses a type of the transport", async (t) => {
        const { app, webappSockets } = await buildProbePod(t);

        assert.throws(() => {
            webappSockets.accept(
                undefined as never,
                {
                    protocol: {
                        name: "broken",
                        requests: { ping: { data: Type.Object({}) } },
                        events: { reply: Type.Object({}) },
                    },
                    guard: () => true,
                    requests: {
                        ping: () => {
                            return;
                        },
                    },
                },
                app.log,
            );
        }, /reserved types ping, reply/);
    });
});

async function buildProbePod(
    t: TestContext,
    {
        timeouts,
        ...options
    }: {
        resourceName?: string;
        databaseName?: string;
        timeouts?: Partial<WebappSocketTimeouts>;
    } = {},
) {
    const state: ProbeState = { isAllowed: true, calls: [] };
    const { app, databaseName } = await buildTestApp({
        t,
        ...options,
        webappSocketTimeouts: timeouts,
        plugins: [probeSocketPlugin(state)],
    });
    const connect = await listenForWebappSockets(t, app, "/api/probe/socket");

    return {
        app,
        databaseName,
        state,
        connect,
        webappSockets: app.getDecorator<WebappSockets>("webappSockets"),
        join: async (
            telegramUserId: number,
            { skipHello = true }: { skipHello?: boolean } = {},
        ) => {
            const session = await openWebappTestSession(app, telegramUserId);
            const socket = await connect();
            const inbox = collectFromWebappSocket(socket);

            sendToWebappSocket(socket, authOf(session.token));
            assert.equal((await inbox.next()).type, "reply");

            if (skipHello) {
                await inbox.next();
            }

            return { ...session, socket, inbox };
        },
    };
}

function probeSocketPlugin(state: ProbeState): FastifyPluginAsync {
    return async (fastify) => {
        const webappSockets =
            fastify.getDecorator<WebappSockets>("webappSockets");
        const probeApp: WebappSocketApp<typeof probeProtocol> = {
            protocol: probeProtocol,
            guard: async () => {
                await state.guardGate;

                return state.isAllowed;
            },
            requests: {
                echo: ({ text }, { user }) => ({
                    text,
                    userId: user._id.toHexString(),
                }),
                note: ({ text }, { send }) => {
                    send("noted", { text });
                },
            },
            open: async ({ send }) => {
                state.calls.push("open");
                send("hello", { from: "open" });
                await state.openGate;
                state.calls.push("opened");
            },
            close: () => {
                state.calls.push("close");
            },
        };

        fastify.get(
            "/api/probe/socket",
            { websocket: true },
            (socket, request) => {
                webappSockets.accept(socket, probeApp, request.log);
            },
        );
    };
}

async function waitFor(condition: () => boolean): Promise<void> {
    const deadline = Date.now() + 2_000;

    while (!condition()) {
        if (Date.now() > deadline) {
            throw new Error("The condition stayed false for 2 s");
        }

        await setTimeout(10);
    }
}
