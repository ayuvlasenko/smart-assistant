import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    buildWebappInitData,
    testWebappBotToken,
} from "../../../test/webapp-fixtures.js";
import {
    checkWebappInitData,
    hashWebappInitData,
    webappInitDataMaxAgeMilliseconds,
} from "./webapp-init-data.js";

const now = new Date("2026-12-01T12:00:00Z");

void describe("checkWebappInitData", () => {
    void it("accepts the hash that the Telegram algorithm gives", () => {
        const initData = new URLSearchParams([
            ["query_id", "AAE"],
            ["user", '{"id":42,"first_name":"Ann"}'],
            ["auth_date", "1700000000"],
            [
                "hash",
                "e45cb2573103bcd1f7ccbd58a1edd57c455c27b0b7bde34f4066e0c5b4a4edef",
            ],
        ]).toString();

        assert.deepEqual(
            checkWebappInitData(
                initData,
                "1111111111:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                new Date(1_700_000_000_000),
            ),
            { status: "valid", user: { id: 42, first_name: "Ann" } },
        );
    });

    void it("returns the user of valid init data", () => {
        const user = {
            id: 987655002,
            first_name: "Ann",
            username: "ann",
            language_code: "uk",
        };

        assert.deepEqual(
            checkWebappInitData(
                buildWebappInitData({ user, authDate: now }),
                testWebappBotToken,
                now,
            ),
            { status: "valid", user },
        );
    });

    void it("rejects init data signed with the token of another bot", () => {
        assert.deepEqual(
            checkWebappInitData(
                buildWebappInitData({
                    botToken: "42:child-token",
                    authDate: now,
                }),
                testWebappBotToken,
                now,
            ),
            { status: "invalid", reason: "signature" },
        );
    });

    void it("rejects a changed user", () => {
        const initData = new URLSearchParams(
            buildWebappInitData({ authDate: now }),
        );

        initData.set("user", '{"id":1,"first_name":"Eve"}');

        assert.deepEqual(
            checkWebappInitData(initData.toString(), testWebappBotToken, now),
            { status: "invalid", reason: "signature" },
        );
    });

    void it("rejects a field that is sent twice", () => {
        const initData = `${buildWebappInitData({ authDate: now })}&user=%7B%22id%22%3A1%7D`;

        assert.deepEqual(
            checkWebappInitData(initData, testWebappBotToken, now),
            { status: "invalid", reason: "malformed" },
        );
    });

    void it("rejects init data without a hash", () => {
        assert.deepEqual(
            checkWebappInitData(
                "auth_date=1700000000",
                testWebappBotToken,
                now,
            ),
            { status: "invalid", reason: "malformed" },
        );
    });

    void it("rejects init data older than a day or from the future", () => {
        const old = new Date(
            now.getTime() - webappInitDataMaxAgeMilliseconds - 1000,
        );
        const future = new Date(now.getTime() + 120_000);

        for (const authDate of [old, future]) {
            assert.deepEqual(
                checkWebappInitData(
                    buildWebappInitData({ authDate }),
                    testWebappBotToken,
                    now,
                ),
                { status: "invalid", reason: "expired" },
            );
        }
    });

    void it("rejects signed init data without a user", () => {
        const fields: [string, string][] = [
            ["auth_date", String(now.getTime() / 1000)],
        ];
        const initData = new URLSearchParams([
            ...fields,
            ["hash", hashWebappInitData(testWebappBotToken, fields)],
        ]).toString();

        assert.deepEqual(
            checkWebappInitData(initData, testWebappBotToken, now),
            { status: "invalid", reason: "noUser" },
        );
    });
});
