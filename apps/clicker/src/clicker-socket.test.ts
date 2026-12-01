import assert from "node:assert/strict";
import { describe, it, TestContext } from "node:test";
import { SessionRefusedError } from "./clicker-session.ts";
import {
    ClickerSocket,
    ClickerSocketStatus,
    clickerSocketTimings,
} from "./clicker-socket.ts";

class FakeSocket {
    readonly sent: unknown[] = [];
    readyState = 0;
    isClosedByClient = false;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;

    send(data: string): void {
        this.sent.push(JSON.parse(data));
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

    closeFromServer(code: number): void {
        this.readyState = 3;
        this.onclose?.({ code });
    }
}

const secondRetryMilliseconds = clickerSocketTimings.firstRetryMilliseconds * 2;

interface Harness {
    socket: ClickerSocket;
    sockets: FakeSocket[];
    statuses: ClickerSocketStatus[];
    sessions: { count: number };
    connect: () => Promise<FakeSocket>;
}

void describe("ClickerSocket", () => {
    void it("sends the token of the session first and gets ready", async (t) => {
        const { connect, statuses } = build(t);
        const fake = await connect();

        assert.deepEqual(fake.sent, [{ type: "auth", token: "token-1" }]);
        assert.deepEqual(statuses, ["connecting", "ready"]);
    });

    void it("answers a ping with the round trip and the time of the server", async (t) => {
        const { socket, connect } = build(t);
        const fake = await connect();
        const pong = socket.ping();

        t.mock.timers.tick(40);
        fake.answer({ type: "pong", id: 1, time: 1_796_150_000_000 });

        assert.deepEqual(fake.sent.at(-1), { type: "ping", id: 1 });
        assert.deepEqual(await pong, {
            roundTripMilliseconds: 40,
            serverTime: 1_796_150_000_000,
        });
    });

    void it("ignores a message that it does not know", async (t) => {
        const { socket, statuses, connect } = build(t);
        const fake = await connect();
        const pong = socket.ping();

        fake.onmessage?.({ data: "not json" });
        fake.answer({ type: "reward", coins: 5 });
        fake.answer({ type: "pong", id: 1, time: "now" });
        fake.answer({ type: "pong", id: 1, time: 7 });

        assert.equal((await pong).serverTime, 7);
        assert.deepEqual(statuses, ["connecting", "ready"]);
    });

    void it("connects again with the same session after the socket drops, later each time", async (t) => {
        const { sockets, sessions, statuses, connect } = build(t);
        const fake = await connect();

        fake.closeFromServer(1006);
        t.mock.timers.tick(clickerSocketTimings.firstRetryMilliseconds - 1);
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

    void it("opens a new session after the server closes with 4401", async (t) => {
        const { sockets, sessions, connect } = build(t);
        const fake = await connect();

        fake.closeFromServer(4401);
        t.mock.timers.tick(clickerSocketTimings.firstRetryMilliseconds);
        await settle();
        sockets[1]?.open();

        assert.equal(sessions.count, 2);
        assert.deepEqual(sockets[1]?.sent, [
            { type: "auth", token: "token-2" },
        ]);
    });

    void it("connects once after the socket closes while a ping waits for its pong", async (t) => {
        const { sockets, statuses, connect } = build(t);
        const fake = await connect();

        t.mock.timers.tick(clickerSocketTimings.heartbeatMilliseconds);
        fake.closeFromServer(1006);
        await settle();

        assert.equal(sockets.length, 1);
        assert.equal(statuses.at(-1), "waiting");

        t.mock.timers.tick(clickerSocketTimings.firstRetryMilliseconds);
        await settle();
        sockets[1]?.open();
        sockets[1]?.answer({ type: "ready" });
        t.mock.timers.tick(clickerSocketTimings.maxRetryMilliseconds);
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
        t.mock.timers.tick(clickerSocketTimings.firstRetryMilliseconds);
        await settle();

        assert.equal(sessions.count, 2);
        assert.equal(sockets.length, 2);
    });

    void it("stops for good after the server closes with 4403", async (t) => {
        const { sockets, statuses, connect } = build(t);
        const fake = await connect();

        fake.closeFromServer(4403);
        t.mock.timers.tick(clickerSocketTimings.maxRetryMilliseconds);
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
        t.mock.timers.tick(clickerSocketTimings.maxRetryMilliseconds);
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
        t.mock.timers.tick(clickerSocketTimings.firstRetryMilliseconds);
        await settle();

        assert.equal(sockets.length, 1);
    });

    void it("pings on a timer and connects again when no pong comes", async (t) => {
        const { sockets, connect } = build(t);
        const fake = await connect();

        t.mock.timers.tick(clickerSocketTimings.heartbeatMilliseconds);
        fake.answer({ type: "pong", id: 1, time: 0 });
        await settle();
        t.mock.timers.tick(clickerSocketTimings.heartbeatMilliseconds);
        await settle();

        assert.deepEqual(fake.sent.slice(1), [
            { type: "ping", id: 1 },
            { type: "ping", id: 2 },
        ]);
        assert.equal(sockets.length, 1);

        t.mock.timers.tick(clickerSocketTimings.pongMilliseconds);
        await settle();

        assert.equal(fake.isClosedByClient, true);
        assert.equal(sockets.length, 2);
    });

    void it("connects again when the server does not get ready in time", async (t) => {
        const { socket, sockets } = build(t);

        socket.start();
        await settle();
        sockets[0]?.open();
        t.mock.timers.tick(clickerSocketTimings.connectMilliseconds);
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
        sockets[1]?.answer({ type: "ready" });
        t.mock.timers.tick(clickerSocketTimings.maxRetryMilliseconds);
        await settle();

        assert.equal(sockets.length, 2);
    });

    void it("checks a ready socket on resume and replaces one that does not answer", async (t) => {
        const { socket, sockets, connect } = build(t);
        const alive = await connect();

        socket.resume();
        alive.answer({ type: "pong", id: 1, time: 0 });
        await settle();
        t.mock.timers.tick(clickerSocketTimings.resumePongMilliseconds);
        await settle();

        assert.equal(sockets.length, 1);

        socket.resume();
        t.mock.timers.tick(clickerSocketTimings.resumePongMilliseconds);
        await settle();

        assert.equal(alive.isClosedByClient, true);
        assert.equal(sockets.length, 2);
    });

    void it("closes the socket and stays closed after stop", async (t) => {
        const { socket, sockets, connect } = build(t);
        const fake = await connect();

        socket.stop();
        socket.resume();
        t.mock.timers.tick(clickerSocketTimings.maxRetryMilliseconds);
        await settle();

        assert.equal(fake.isClosedByClient, true);
        assert.equal(sockets.length, 1);
    });
});

function build(t: TestContext, openSession?: () => string): Harness {
    const sockets: FakeSocket[] = [];
    const statuses: ClickerSocketStatus[] = [];
    const sessions = { count: 0 };

    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });

    const socket = new ClickerSocket({
        url: "wss://foo.bar/api/clicker/socket",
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
            fake.answer({ type: "ready" });

            return fake;
        },
    };
}

async function settle(): Promise<void> {
    for (let turn = 0; turn < 5; turn += 1) {
        await Promise.resolve();
    }
}
