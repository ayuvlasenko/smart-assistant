import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { useTestMongo } from "../../../test/mongo.js";
import {
    buildTelegramPrivateChat,
    testTelegramBotId,
} from "../../../test/telegram-fixtures.js";
import { buildTelegramSceneBot } from "../../../test/telegram-scene-bot.js";
import clickerHandlersPlugin, {
    clickerModule,
    clickerPlayGrant,
} from "./clicker-handlers.js";

const testMongo = useTestMongo();
const playKeyboard = [
    [
        {
            text: "🎮 Play",
            web_app: {
                url: `https://foo.bar/clicker/?bot=${testTelegramBotId}`,
            },
        },
    ],
];

void describe("/play", () => {
    void it("sends the button of the web app only to users with the play grant", async (t) => {
        const bot = await buildTelegramSceneBot({
            testMongo,
            t,
            modules: [clickerModule],
            plugins: [clickerHandlersPlugin],
        });
        const chat = buildTelegramPrivateChat({ id: 987655301 });

        await bot.sendText(chat, "/play");
        await bot.allowUser(chat.id, [clickerPlayGrant]);
        await bot.sendText(chat, "/play");

        assert.deepEqual(bot.readSentTexts(), [
            "The game opens in a window inside Telegram.",
        ]);
        assert.deepEqual(await bot.readKeyboards(chat.id), [playKeyboard]);
    });

    void it("stays silent in a bot without the clicker module", async (t) => {
        const bot = await buildTelegramSceneBot({
            testMongo,
            t,
            modules: ["ping"],
            plugins: [clickerHandlersPlugin],
        });
        const chat = buildTelegramPrivateChat({ id: 987655302 });

        await bot.allowUser(chat.id, [clickerPlayGrant]);
        await bot.sendText(chat, "/play");

        assert.deepEqual(bot.readSentTexts(), []);
    });

    void it("opens on /start in a bot whose start module is the clicker", async (t) => {
        const bot = await buildTelegramSceneBot({
            testMongo,
            t,
            modules: [clickerModule],
            plugins: [clickerHandlersPlugin],
        });
        const chat = buildTelegramPrivateChat({ id: 987655303 });

        await bot.botsRepository.setStartModule(
            bot.botsRegistry.rootId,
            clickerModule,
            new Date(),
        );
        await bot.allowUser(chat.id, [clickerPlayGrant]);
        await bot.sendText(chat, "/start");

        assert.deepEqual(await bot.readKeyboards(chat.id), [playKeyboard]);
    });
});
