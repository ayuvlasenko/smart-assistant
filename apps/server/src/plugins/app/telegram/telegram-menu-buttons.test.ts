import fp from "fastify-plugin";
import assert from "node:assert/strict";
import { describe, it, TestContext } from "node:test";
import { useTestMongo } from "../../../test/mongo.js";
import {
    buildTelegramBotServiceTestApp,
    BuildTelegramBotServiceTestAppOptions,
} from "../../../test/telegram-bot-service-helper.js";
import { TelegramMenuButtons } from "./telegram-menu-buttons.js";

const testMongo = useTestMongo();
const pingButton = {
    type: "web_app",
    text: "Open ping",
    web_app: { url: "https://foo.bar/ping/" },
};

const pingMenuButtonPlugin = fp(
    async (fastify) => {
        fastify
            .getDecorator<TelegramMenuButtons>("telegramMenuButtons")
            .register("ping", {
                text: () => pingButton.text,
                url: () => pingButton.web_app.url,
            });
    },
    { dependencies: ["telegram-menu-buttons"] },
);

void describe("TelegramMenuButtons", () => {
    void it("sets the button of the module of a bot on start, once while it stays the same", async (t) => {
        const { telegramApiService, telegramBotService } = await buildApp(t, {
            menuButtonModule: "ping",
        });

        await telegramBotService.setUpOnStart();
        await telegramBotService.setUpOnStart();

        assert.deepEqual(
            telegramApiService.setChatMenuButton.mock.calls.map(
                (call) => call.arguments,
            ),
            [[{ menu_button: pingButton }]],
        );
    });

    void it("leaves the button of a bot that picked no module as it is", async (t) => {
        const { telegramApiService, telegramBotService } = await buildApp(t);

        await telegramBotService.setUpOnStart();

        assert.equal(telegramApiService.setChatMenuButton.mock.callCount(), 0);
    });

    void it("sets the button again on every webhook refresh of a preview", async (t) => {
        const { telegramApiService, telegramBotService } = await buildApp(t, {
            menuButtonModule: "ping",
            environment: "preview",
        });

        await telegramBotService.refreshWebhooks();
        await telegramBotService.refreshWebhooks();

        assert.equal(telegramApiService.setChatMenuButton.mock.callCount(), 2);
    });

    void it("gives the bot the list of commands back when its choice is removed", async (t) => {
        const {
            app,
            botsRegistry,
            botsRepository,
            telegramApiService,
            telegramBots,
        } = await buildApp(t, { menuButtonModule: "ping" });
        const menuButtons = app.getDecorator<TelegramMenuButtons>(
            "telegramMenuButtons",
        );

        await menuButtons.apply(await telegramBots.root());
        await botsRepository.setMenuButtonModule(
            botsRegistry.rootId,
            undefined,
            new Date(),
        );
        await menuButtons.apply(await telegramBots.root());

        assert.deepEqual(
            telegramApiService.setChatMenuButton.mock.calls.map(
                (call) => call.arguments[0].menu_button,
            ),
            [pingButton, { type: "commands" }],
        );
    });

    void it("refuses a second button for one module", async (t) => {
        const { app } = await buildApp(t);

        assert.throws(() => {
            app.getDecorator<TelegramMenuButtons>(
                "telegramMenuButtons",
            ).register("ping", { text: () => "", url: () => "" });
        }, /already registered/);
    });
});

async function buildApp(
    t: TestContext,
    {
        menuButtonModule,
        ...options
    }: Partial<BuildTelegramBotServiceTestAppOptions> & {
        menuButtonModule?: string;
    } = {},
) {
    const app = await buildTelegramBotServiceTestApp({
        testMongo,
        t,
        plugins: [pingMenuButtonPlugin],
        ...options,
    });

    if (menuButtonModule) {
        await app.botsRepository.setMenuButtonModule(
            app.botsRegistry.rootId,
            menuButtonModule,
            new Date(),
        );
    }

    return app;
}
