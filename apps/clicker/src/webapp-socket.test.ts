import { Object as TObject, String as TString } from "@sinclair/typebox";
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { WebappSocketProtocol } from "webapp-protocol/webapp-socket-protocol";
import { SessionRefusedError } from "./clicker-session.ts";
import {
    WebappSocket,
    type WebappSocketStatus,
    webappSocketTimings,
} from "./webapp-socket.ts";

const probeProtocol = {
    name: "probe",
    requests: {
        echo: {
            data: TObject({ text: TString() }),
            reply: TObject({ text: TString() }),
        },
        note: { data: TObject({ text: TString() }) },
    },
    events: {
        hello: TObject({ from: TString() }),
    },
} satisfies WebappSocketProtocol;

interface SentMessage {
    type: string;
    id?: number;
    data?: unknown;
}

class FakeSocket {
    readonly sent: SentMessage[] = [];
    readyState = 0;
    isClosedByClient = false;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;

    send(data: string): void {
        this.sent.push(JSON.parse(data) as SentMessage);
    }

    close(): void {
        this.readyState = 3;
        this.isClosedByClient = true;
    }

    open(): void {
        this.readyState = 1;
        this.onopen?.();
    }

    answer(message: unknown): void {
        this.onmessage?.({ data: JSON.stringify(message) });
    }

    reply(data: unknown): void {
        this.answer({ type: "reply", id: this.sent.at(-1)?.id, data });
    }

    closeFromServer(code: number): void {
        this.readyState = 3;
        this.onclose?.({ code });
    }
}

const secondRetryMilliseconds = webappSocketTimings.firstRetryMilliseconds * 2;

interface Harness {
    socket: WebappSocket<typeof probeProtocol>;
    sockets: FakeSocket[];
    statuses: WebappSocketStatus[];
    sessions: { count: number };
    connect: () => Promise<FakeSocket>;
}

void describe("WebappSocket", () => {
    void it("sends the token of the session first and gets ready after its reply", async (t) => {
        const { socket, sockets, statuses } = build(t);

        socket.start();
        await settle();

        const [fake] = sockets;

        assert.ok(fake);
        fake.open();

        assert.deepEqual(fake.sent, [
            { type: "auth", id: 1, data: { token: "token-1" } },
        ]);
        assert.deepEqual(statuses, ["connecting"]);

        fake.reply({});
        await settle();

        assert.deepEqual(statuses, ["connecting", "ready"]);
    });

    void it("resolves a request with the reply of the server", async (t) => {
        const { socket, connect } = build(t);
        const fake = await connect();
        const reply = socket.request("echo", { text: "tap" });

        assert.deepEqual(fake.sent.at(-1), {
            type: "echo",
            id: 2,
            data: { text: "tap" },
        });

        fake.reply({ text: "tap" });

        assert.deepEqual(await reply, { text: "tap" });
    });

    void it("rejects a request whose reply does not fit the protocol", async (t) => {
        const { socket, connect } = build(t);
        const fake = await connect();
        const reply = socket.request("echo", { text: "tap" });

        fake.reply({ text: 5 });

        await assert.rejects(reply, /The reply to "echo" is not valid/);
    });

    void it("rejects a request that gets no reply in time and keeps the socket", async (t) => {
        const { socket, sockets, connect } = build(t);

        await connect();

        const reply = socket.request("echo", { text: "tap" });

        t.mock.timers.tick(webappSocketTimings.replyMilliseconds);

        await assert.rejects(reply, /The server did not answer "echo"/);
        assert.equal(sockets.length, 1);
    });

    void it("sends a message without a reply", async (t) => {
        const { socket, connect } = build(t);
        const fake = await connect();

        assert.equal(socket.send("note", { text: "tap" }), true);
        assert.deepEqual(fake.sent.at(-1), {
            type: "note",
            data: { text: "tap" },
        });
    });

    void it("sends nothing while it is not ready", async (t) => {
        const { socket, sockets } = build(t);

        socket.start();
        await settle();
        sockets[0]?.open();

        assert.equal(socket.send("note", { text: "tap" }), false);
        await assert.rejects(
            socket.request("echo", { text: "tap" }),
            /The socket is not ready/,
        );
        assert.equal(sockets[0]?.sent.length, 1);
    });

    void it("gives an event of the server to its listeners until they leave", async (t) => {
        const { socket, connect } = build(t);
        const fake = await connect();
        const heard: string[] = [];
        const leave = socket.on("hello", ({ from }) => heard.push(from));

        fake.answer({ type: "hello", data: { from: "first" } });
        leave();
        fake.answer({ type: "hello", data: { from: "second" } });

        assert.deepEqual(heard, ["first"]);
    });

    void it("ignores a message that it does not know", async (t) => {
        const { socket, statuses, connect } = build(t);
        const fake = await connect();
        const heard: string[] = [];
        const reply = socket.request("echo", { text: "tap" });

        socket.on("hello", ({ from }) => heard.push(from));
        fake.onmessage?.({ data: "not json" });
        fake.answer({ type: "reward", data: { coins: 5 } });
        fake.answer({ type: "constructor", data: {} });
        fake.answer({ type: "hello", data: { from: 5 } });
        fake.answer({ type: "reply", id: 99, data: { text: "another" } });
        fake.answer({ kind: "hello" });
        fake.reply({ text: "tap" });

        assert.deepEqual(await reply, { text: "tap" });
        assert.deepEqual(heard, []);
        assert.deepEqual(statuses, ["connecting", "ready"]);
    });

    void it("connects again with the same session after the socket drops, later each time", async (t) => {
        const { sockets, sessions, statuses, connect } = build(t);
        const fake = await connect();

        fake.closeFromServer(1006);
        t.mock.timers.tick(webappSocketTimings.firstRetryMilliseconds - 1);
        await settle();

        assert.equal(sockets.length, 1);

        t.mock.timers.tick(1);
        await settle();
        sockets[1]?.closeFromServer(1006);
        t.mock.timers.tick(secondRetryMilliseconds - 1);
        await settle();

        assert.equal(sockets.length, 2);

        t.mock.timers.tick(1);
        await settle();

        assert.equal(sockets.length, 3);
        assert.equal(sessions.count, 1);
        assert.deepEqual(statuses, [
            "connecting",
            "ready",
            "waiting",
            "connecting",
            "waiting",
            "connecting",
        ]);
    });

    void it("rejects the requests that wait when the socket drops", async (t) => {
        const { socket, connect } = build(t);
        const fake = await connect();
        const reply = socket.request("echo", { text: "tap" });

        fake.closeFromServer(1006);

        await assert.rejects(reply, /The socket closed/);
    });

    void it("opens a new session after the server closes with 4401", async (t) => {
        const { sockets, sessions, connect } = build(t);
        const fake = await connect();

        fake.closeFromServer(4401);
        t.mock.timers.tick(webappSocketTimings.firstRetryMilliseconds);
        await settle();
        sockets[1]?.open();

        assert.equal(sessions.count, 2);
        assert.deepEqual(sockets[1]?.sent, [
            { type: "auth", id: 2, data: { token: "token-2" } },
        ]);
    });

    void it("connects once after the socket closes while a ping waits for its reply", async (t) => {
        const { sockets, statuses, connect } = build(t);
        const fake = await connect();

        t.mock.timers.tick(webappSocketTimings.heartbeatMilliseconds);
        fake.closeFromServer(1006);
        await settle();

        assert.equal(sockets.length, 1);
        assert.equal(statuses.at(-1), "waiting");

        t.mock.timers.tick(webappSocketTimings.firstRetryMilliseconds);
        await settle();
        sockets[1]?.open();
        sockets[1]?.reply({});
        await settle();
        t.mock.timers.tick(webappSocketTimings.maxRetryMilliseconds);
        await settle();

        assert.equal(sockets.length, 2);
        assert.equal(sockets[1]?.isClosedByClient, false);
        assert.equal(statuses.at(-1), "ready");
    });

    void it("opens one new session after the server closes with 4401 in answer to a ping", async (t) => {
        const { socket, sockets, sessions, connect } = build(t);
        const fake = await connect();

        socket.resume();
        fake.closeFromServer(4401);
        await settle();
        t.mock.timers.tick(webappSocketTimings.firstRetryMilliseconds);
        await settle();

        assert.equal(sessions.count, 2);
        assert.equal(sockets.length, 2);
    });

    void it("stops for good after the server closes with 4403", async (t) => {
        const { sockets, statuses, connect } = build(t);
        const fake = await connect();

        fake.closeFromServer(4403);
        t.mock.timers.tick(webappSocketTimings.maxRetryMilliseconds);
        await settle();

        assert.equal(sockets.length, 1);
        assert.equal(statuses.at(-1), "forbidden");
    });

    void it("stops for good when the server refuses the init data", async (t) => {
        const { socket, sockets, statuses } = build(t, () => {
            throw new SessionRefusedError();
        });

        socket.start();
        await settle();
        t.mock.timers.tick(webappSocketTimings.maxRetryMilliseconds);
        await settle();

        assert.equal(sockets.length, 0);
        assert.deepEqual(statuses, ["connecting", "expired"]);
    });

    void it("tries the session again after a failed request", async (t) => {
        let requests = 0;
        const { socket, sockets } = build(t, () => {
            requests += 1;

            if (requests === 1) {
                throw new Error("The session request failed with 503");
            }

            return "token";
        });

        socket.start();
        await settle();
        t.mock.timers.tick(webappSocketTimings.firstRetryMilliseconds);
        await settle();

        assert.equal(sockets.length, 1);
    });

    void it("pings on a timer and connects again when no reply comes", async (t) => {
        const { sockets, connect } = build(t);
        const fake = await connect();

        t.mock.timers.tick(webappSocketTimings.heartbeatMilliseconds);
        fake.reply({ time: 0 });
        await settle();
        t.mock.timers.tick(webappSocketTimings.heartbeatMilliseconds);
        await settle();

        assert.deepEqual(fake.sent.slice(1), [
            { type: "ping", id: 2, data: {} },
            { type: "ping", id: 3, data: {} },
        ]);
        assert.equal(sockets.length, 1);

        t.mock.timers.tick(webappSocketTimings.replyMilliseconds);
        await settle();

        assert.equal(fake.isClosedByClient, true);
        assert.equal(sockets.length, 2);
    });

    void it("connects again when the server does not get ready in time", async (t) => {
        const { socket, sockets } = build(t);

        socket.start();
        await settle();
        sockets[0]?.open();
        t.mock.timers.tick(webappSocketTimings.connectMilliseconds);
        await settle();

        assert.equal(sockets[0]?.isClosedByClient, true);
        assert.equal(sockets.length, 2);
    });

    void it("connects at once on resume while it waits to try again", async (t) => {
        const { socket, sockets, connect } = build(t);
        const fake = await connect();

        fake.closeFromServer(1006);
        socket.resume();
        await settle();

        assert.equal(sockets.length, 2);

        sockets[1]?.open();
        sockets[1]?.reply({});
        await settle();
        t.mock.timers.tick(webappSocketTimings.maxRetryMilliseconds);
        await settle();

        assert.equal(sockets.length, 2);
    });

    void it("checks a ready socket on resume and replaces one that does not answer", async (t) => {
        const { socket, sockets, connect } = build(t);
        const alive = await connect();

        socket.resume();
        alive.reply({ time: 0 });
        await settle();
        t.mock.timers.tick(webappSocketTimings.resumeReplyMilliseconds);
        await settle();

        assert.equal(sockets.length, 1);

        socket.resume();
        t.mock.timers.tick(webappSocketTimings.resumeReplyMilliseconds);
        await settle();

        assert.equal(alive.isClosedByClient, true);
        assert.equal(sockets.length, 2);
    });

    void it("closes the socket and stays closed after stop", async (t) => {
        const { socket, sockets, connect } = build(t);
        const fake = await connect();

        socket.stop();
        socket.resume();
        t.mock.timers.tick(webappSocketTimings.maxRetryMilliseconds);
        await settle();

        assert.equal(fake.isClosedByClient, true);
        assert.equal(sockets.length, 1);
    });

    void it("takes a protocol whose request has the name of an object method", () => {
        assert.doesNotThrow(
            () =>
                new WebappSocket({
                    url: "wss://foo.bar/socket",
                    protocol: {
                        name: "methods",
                        requests: {
                            toString: { data: TObject({}) },
                            constructor: { data: TObject({}) },
                        },
                        events: {},
                    },
                    openSession: async () => "token",
                    onStatus: () => undefined,
                }),
        );
    });

    void it("refuses a protocol that uses a type of the transport", () => {
        assert.throws(
            () =>
                new WebappSocket({
                    url: "wss://foo.bar/socket",
                    protocol: {
                        name: "broken",
                        requests: { auth: { data: TObject({}) } },
                        events: {},
                    },
                    openSession: async () => "token",
                    onStatus: () => undefined,
                }),
            /reserved types auth/,
        );
    });
});

function build(t: TestContext, openSession?: () => string): Harness {
    const sockets: FakeSocket[] = [];
    const statuses: WebappSocketStatus[] = [];
    const sessions = { count: 0 };

    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });

    const socket = new WebappSocket({
        url: "wss://foo.bar/api/probe/socket",
        protocol: probeProtocol,
        openSession: async () => {
            sessions.count += 1;

            return openSession ? openSession() : `token-${sessions.count}`;
        },
        onStatus: (status) => statuses.push(status),
        createSocket: () => {
            const fake = new FakeSocket();

            sockets.push(fake);

            return fake as unknown as WebSocket;
        },
        random: () => 1,
    });

    return {
        socket,
        sockets,
        statuses,
        sessions,
        connect: async () => {
            socket.start();
            await settle();

            const [fake] = sockets;

            assert.ok(fake);
            fake.open();
            fake.reply({});
            await settle();

            return fake;
        },
    };
}

async function settle(): Promise<void> {
    for (let turn = 0; turn < 5; turn += 1) {
        await Promise.resolve();
    }
}
