import assert from "node:assert/strict";
import { describe, it, TestContext } from "node:test";
import { useTestMongo } from "../../../test/mongo.js";
import { buildTwoBotsTestApp } from "../../../test/telegram-bot-service-helper.js";
import {
    testBotId,
    testTelegramBotId,
} from "../../../test/telegram-fixtures.js";
import { buildWebappInitData } from "../../../test/webapp-fixtures.js";
import { UsersService } from "../users/users-service.js";
import { webappInitDataMaxAgeMilliseconds } from "./webapp-init-data.js";
import webappSessionsPlugin, {
    webappSessionMaxAgeMilliseconds,
    WebappSessions,
} from "./webapp-sessions.js";

const testMongo = useTestMongo();
const childTelegramBotId = "42";
const childBotToken = "42:child-token";

void describe("WebappSessions", () => {
    void it("opens a session for the user of the init data and creates the user as a newcomer", async (t) => {
        const { sessions, usersRepository } = await buildSessions(t);

        const token = await sessions.open(
            testTelegramBotId,
            buildWebappInitData({
                user: {
                    id: 987655101,
                    first_name: "Ann",
                    username: "ann",
                    language_code: "uk-UA",
                },
            }),
        );

        assert.ok(token);

        const user = await sessions.find(token);
        const stored = await usersRepository.findOneByTelegramId(
            testBotId,
            "987655101",
        );

        assert.ok(user);
        assert.ok(stored);
        assert.deepEqual(user, stored);
        assert.deepEqual(
            {
                isBanned: stored.isBanned,
                firstName: stored.firstName,
                username: stored.username,
                languageCode: stored.languageCode,
            },
            {
                isBanned: true,
                firstName: "Ann",
                username: "ann",
                languageCode: "uk",
            },
        );
    });

    void it("finds the user with the grants of the moment of the call", async (t) => {
        const { app, sessions } = await buildSessions(t);
        const token = await sessions.open(
            testTelegramBotId,
            buildWebappInitData({ user: { id: 987655102, first_name: "Ann" } }),
        );

        assert.ok(token);

        const before = await sessions.find(token);

        assert.ok(before);
        await app.usersService.grantAccess(before._id, ["ping.use"]);

        assert.deepEqual((await sessions.find(token))?.grants, ["ping.use"]);
    });

    void it("refuses init data of another bot, old init data and an unknown bot", async (t) => {
        const { sessions } = await buildSessions(t);

        assert.equal(
            await sessions.open(
                testTelegramBotId,
                buildWebappInitData({ botToken: childBotToken }),
            ),
            undefined,
        );
        assert.equal(
            await sessions.open(
                testTelegramBotId,
                buildWebappInitData({
                    authDate: new Date(
                        Date.now() - webappInitDataMaxAgeMilliseconds - 60_000,
                    ),
                }),
            ),
            undefined,
        );
        assert.equal(
            await sessions.open("777", buildWebappInitData()),
            undefined,
        );
    });

    void it("doesn't find the session of another bot", async (t) => {
        const { sessions } = await buildSessions(t);
        const token = await sessions.open(
            childTelegramBotId,
            buildWebappInitData({ botToken: childBotToken }),
        );

        assert.ok(token);
        assert.ok(await sessions.find(token));
        assert.equal(
            await sessions.find(
                token.replace(
                    `${childTelegramBotId}.`,
                    `${testTelegramBotId}.`,
                ),
            ),
            undefined,
        );
    });

    void it("doesn't find a session after its bot is stopped", async (t) => {
        const { app, sessions, childBotId } = await buildSessions(t);
        const token = await sessions.open(
            childTelegramBotId,
            buildWebappInitData({ botToken: childBotToken }),
        );

        assert.ok(token);
        await app.botsRepository.disable(childBotId, new Date());

        assert.equal(await sessions.find(token), undefined);
    });

    void it("doesn't find a session 24 h after it was opened, though it was used", async (t) => {
        const { sessions } = await buildSessions(t);
        const openedAt = Date.now();

        t.mock.timers.enable({ apis: ["Date"], now: openedAt });

        const token = await sessions.open(
            testTelegramBotId,
            buildWebappInitData(),
        );

        assert.ok(token);
        t.mock.timers.setTime(
            openedAt + webappSessionMaxAgeMilliseconds - 60_000,
        );
        assert.ok(await sessions.find(token));

        t.mock.timers.setTime(openedAt + webappSessionMaxAgeMilliseconds);

        assert.equal(await sessions.find(token), undefined);
    });

    void it("doesn't find a token it did not give out", async (t) => {
        const { sessions } = await buildSessions(t);

        for (const token of [
            "",
            "not-a-token",
            `${testTelegramBotId}.${"a".repeat(43)}`,
        ]) {
            assert.equal(await sessions.find(token), undefined);
        }
    });
});

async function buildSessions(t: TestContext) {
    const app = await buildTwoBotsTestApp({
        testMongo,
        t,
        plugins: [webappSessionsPlugin],
    });

    return {
        app: {
            ...app,
            usersService: app.app.getDecorator<UsersService>("usersService"),
        },
        sessions: app.app.getDecorator<WebappSessions>("webappSessions"),
        usersRepository: app.usersRepository,
        childBotId: app.childBotId,
    };
}
