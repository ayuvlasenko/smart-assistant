import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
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
            requests.push([url, init]);

            return Response.json({ token: "42.token" });
        });

        assert.equal(token, "42.token");
        assert.deepEqual(requests, [
            [
                "/api/webapp/session",
                {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(launch),
                },
            ],
        ]);
    });

    void it("tells a refusal of the init data from a failure of the server", async () => {
        await assert.rejects(
            openClickerSession(launch, async () =>
                Response.json({}, { status: 401 }),
            ),
            SessionRefusedError,
        );
        await assert.rejects(
            openClickerSession(launch, async () =>
                Response.json({}, { status: 503 }),
            ),
            (err: Error) =>
                !(err instanceof SessionRefusedError) &&
                err.message.includes("503"),
        );
    });
});
