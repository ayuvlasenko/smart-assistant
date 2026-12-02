import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    clickerSessionTimeoutMilliseconds,
    openClickerSession,
    readClickerLaunch,
    SessionRefusedError,
} from "./clicker-session.ts";

const launch = { bot: "42", initData: "auth_date=1&hash=abc" };

void describe("readClickerLaunch", () => {
    void it("reads the bot of the URL and the init data of Telegram", () => {
        assert.deepEqual(readClickerLaunch("?bot=42", launch.initData), launch);
    });

    void it("returns nothing outside Telegram or without a bot", () => {
        assert.equal(readClickerLaunch("?bot=42", ""), undefined);
        assert.equal(readClickerLaunch("?bot=42", undefined), undefined);
        assert.equal(readClickerLaunch("", launch.initData), undefined);
    });
});

void describe("openClickerSession", () => {
    void it("posts the launch and returns the token", async () => {
        const requests: unknown[][] = [];

        const token = await openClickerSession(launch, async (url, init) => {
            requests.push([url, init?.method, init?.headers, init?.body]);

            return Response.json({ token: "42.token" });
        });

        assert.equal(token, "42.token");
        assert.deepEqual(requests, [
            [
                "/api/webapp/session",
                "POST",
                { "content-type": "application/json" },
                JSON.stringify(launch),
            ],
        ]);
    });

    void it("tells a refusal of the init data from a failure of the server", async () => {
        for (const status of [400, 401]) {
            await assert.rejects(
                openClickerSession(launch, async () =>
                    Response.json({}, { status }),
                ),
                SessionRefusedError,
            );
        }

        await assert.rejects(
            openClickerSession(launch, async () =>
                Response.json({}, { status: 503 }),
            ),
            (err: Error) =>
                !(err instanceof SessionRefusedError) &&
                err.message.includes("503"),
        );
    });

    void it("refuses an answer without a token", async () => {
        for (const answer of [{}, { token: 42 }, null]) {
            await assert.rejects(
                openClickerSession(launch, async () => Response.json(answer)),
                (err: Error) => !(err instanceof SessionRefusedError),
            );
        }
    });

    void it("gives up a request that gets no answer in time", async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });

        const session = openClickerSession(
            launch,
            (_url, init) =>
                new Promise((_resolve, reject) => {
                    init?.signal?.addEventListener("abort", () => {
                        reject(new Error("The request was aborted"));
                    });
                }),
        );

        t.mock.timers.tick(clickerSessionTimeoutMilliseconds - 1);
        t.mock.timers.tick(1);

        await assert.rejects(
            session,
            (err: Error) =>
                !(err instanceof SessionRefusedError) &&
                err.message === "The request was aborted",
        );
    });
});
