import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WebappSessions } from "../../../plugins/app/webapp/webapp-sessions.js";
import { buildTestApp } from "../../../test/helper.js";
import { createLoggerCollector } from "../../../test/logger-collector.js";
import { testTelegramBotId } from "../../../test/telegram-fixtures.js";
import { buildWebappInitData } from "../../../test/webapp-fixtures.js";

void describe("POST /api/webapp/session", () => {
    void it("gives a session token for valid init data", async (t) => {
        const { app } = await buildTestApp({ t });

        const response = await app.inject({
            method: "POST",
            url: "/api/webapp/session",
            body: {
                bot: testTelegramBotId,
                initData: buildWebappInitData({
                    user: { id: 987655201, first_name: "Ann" },
                }),
            },
        });
        const { token } = response.json<{ token: string }>();

        assert.equal(response.statusCode, 200);
        assert.equal(
            (
                await app
                    .getDecorator<WebappSessions>("webappSessions")
                    .find(token)
            )?.telegramId,
            "987655201",
        );
    });

    void it("answers 401 for init data with a wrong signature and for an unknown bot", async (t) => {
        const { app } = await buildTestApp({ t });

        for (const body of [
            {
                bot: testTelegramBotId,
                initData: buildWebappInitData({ botToken: "42:child-token" }),
            },
            { bot: "777", initData: buildWebappInitData() },
        ]) {
            const response = await app.inject({
                method: "POST",
                url: "/api/webapp/session",
                body,
            });

            assert.equal(response.statusCode, 401);
            assert.deepEqual(response.json(), {
                message: "Unauthorized",
                error: "Unauthorized",
                statusCode: 401,
            });
        }
    });

    void it("answers 400 for a bot that is not a number", async (t) => {
        const { app } = await buildTestApp({ t });

        const response = await app.inject({
            method: "POST",
            url: "/api/webapp/session",
            body: { bot: "root", initData: buildWebappInitData() },
        });

        assert.equal(response.statusCode, 400);
    });

    void it("doesn't write the init data or the token to the logs", async (t) => {
        const logs = createLoggerCollector();
        const { app } = await buildTestApp({ logger: logs.logger, t });
        const initData = buildWebappInitData({
            user: { id: 987655202, first_name: "Ann" },
        });

        const response = await app.inject({
            method: "POST",
            url: "/api/webapp/session",
            body: { bot: testTelegramBotId, initData },
        });
        const logOutput = JSON.stringify(logs.readEntries());

        assert.ok(logOutput.includes("Webapp session opened"));
        assert.ok(
            !logOutput.includes(
                new URLSearchParams(initData).get("hash") ?? "",
            ),
        );
        assert.ok(
            !logOutput.includes(response.json<{ token: string }>().token),
        );
    });
});
