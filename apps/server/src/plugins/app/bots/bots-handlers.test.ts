import { Chat } from "@grammyjs/types";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it, TestContext } from "node:test";
import { Env } from "../../../env.js";
import { BotsBot, buildBotsBot } from "../../../test/bots-bot.js";
import { createLoggerCollector } from "../../../test/logger-collector.js";
import { useTestMongo } from "../../../test/mongo.js";
import { TelegramApiServiceMock } from "../../../test/telegram-api-service-mock.js";
import { setTestBotAutoBan } from "../../../test/telegram-bot-service-helper.js";
import {
    buildTelegramCommandUpdate,
    buildTelegramPrivateChat,
    testBotId,
} from "../../../test/telegram-fixtures.js";
import { buildUserEntity } from "../../../test/user-fixtures.js";
import { adminGrant } from "../access/access-service.js";
import clickerHandlersPlugin, {
    clickerModule,
} from "../clicker/clicker-handlers.js";
import { clickerLocales } from "../clicker/clicker-locales.js";
import pingHandlersPlugin from "../ping/ping-handlers.js";
import { pingLocales } from "../ping/ping-locales.js";
import pokerHandlersPlugin, {
    pokerJoinGrant,
} from "../poker/poker-handlers.js";
import { pokerLocales } from "../poker/poker-locales.js";
import pokerRoomsRepositoryPlugin from "../poker/poker-rooms-repository.js";
import pokerRoomsServicePlugin from "../poker/poker-rooms-service.js";
import { resolveTelegramWebhookUrl } from "../telegram/telegram-bot-service.js";
import { TelegramCommandMenus } from "../telegram/telegram-command-menus.js";
import { telegramLocales } from "../telegram/telegram-locales.js";
import { telegramWebhookSecret } from "../telegram/telegram-webhook-secret.js";
import { UserEntity } from "../users/user-entity.js";
import { botsLocales } from "./bots-locales.js";

const testMongo = useTestMongo();

const en = botsLocales.en;
const childToken = "42:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const childLabel = "@child_42_bot";
const otherToken = "44:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
let nextUpdateId = 5_000_000;

void describe("/bots", () => {
    void it("adds a bot from its token, deletes the token message and shows a link for its owner", async (t) => {
        const logs = createLoggerCollector();
        const bot = await buildBot(t, { logger: logs.logger });
        const admin = buildTelegramPrivateChat({ id: 987657001 });

        await allowAdmin(bot, admin);
        await bot.sendText(admin, "/bots");
        await bot.pressButton(admin, en.addButton);

        const answer = await bot.sendText(admin, childToken);
        const stored = await bot.botsRepository.findOneByTelegramId("42");
        const childApi = bot.childApis.get("42");

        assert.ok(stored);
        assert.notEqual(stored._id, "42");

        const invite = await testMongo.mongo
            .collection("invites")
            .findOne({ botId: stored._id });

        assert.ok(invite);

        assert.equal(stored.username, "child_42_bot");
        assert.ok(!JSON.stringify(stored).includes(childToken));
        assert.ok(
            readDeletedIds(bot).includes(answer.message?.message_id ?? 0),
        );
        assert.deepEqual(
            childApi?.setWebhook.mock.calls.map(
                ({ arguments: [args] }) => args,
            ),
            [
                {
                    url: resolveTelegramWebhookUrl(
                        bot.app.getDecorator<Env>("config"),
                        stored.telegramId,
                    ),
                    secret_token: telegramWebhookSecret(
                        process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN ?? "",
                        stored.telegramId,
                    ),
                },
            ],
        );
        assert.deepEqual(invite.grants, [adminGrant]);
        assert.ok(
            (await bot.readMessageTexts(admin.id))
                .at(-1)
                ?.includes(
                    `https://t.me/child_42_bot?start=invite_${String(invite.token)}`,
                ),
        );
        assert.ok(!JSON.stringify(logs.readEntries()).includes(childToken));
    });

    void it("makes the owner an admin of the new bot only, and keeps update ids of the bots apart", async (t) => {
        const bot = await buildBot(t);
        const admin = buildTelegramPrivateChat({ id: 987657002 });
        const owner = buildTelegramPrivateChat({ id: 987657003 });
        const actor = await allowAdmin(bot, admin);
        const result = await bot.botsService.add(actor, childToken);

        assert.equal(result.status, "added");

        nextUpdateId += 1;

        const updateId = nextUpdateId;
        const childId = result.bot._id;

        await sendTo(
            bot,
            childId,
            owner,
            `/start invite_${result.ownerInvite.token}`,
            updateId,
        );
        await sendTo(bot, testBotId, owner, "/start", updateId);

        const childOwner = await bot.usersRepository.findOneByTelegramId(
            childId,
            String(owner.id),
        );
        const rootOwner = await bot.usersRepository.findOneByTelegramId(
            testBotId,
            String(owner.id),
        );

        assert.equal(childOwner?.isBanned, false);
        assert.deepEqual(childOwner.grants, [adminGrant]);
        assert.deepEqual(rootOwner?.grants, []);
        assert.ok(
            bot.childApis
                .get("42")
                ?.sendMessage.mock.calls.some(
                    ({ arguments: [args] }) => args.chat_id === owner.id,
                ),
        );
    });

    void it("offers no token, move or stop for the root bot", async (t) => {
        const bot = await buildBot(t);
        const admin = buildTelegramPrivateChat({ id: 987657035 });

        await allowAdmin(bot, admin);
        await bot.sendText(admin, "/bots");
        await bot.pressButton(admin, en.rootBot);

        const labels = await bot.readButtonLabels(admin.id);

        assert.ok(labels.includes(en.modulesButton));
        assert.ok(!labels.includes(en.tokenButton));
        assert.ok(!labels.includes(en.moveButton));
        assert.ok(!labels.includes(en.stopButton));
    });

    void it("turns a module of a bot on and off", async (t) => {
        const bot = await buildBot(t, { plugins: [pingHandlersPlugin] });
        const admin = buildTelegramPrivateChat({ id: 987657004 });
        const actor = await allowAdmin(bot, admin);

        const childId = await addChild(bot, actor);

        await bot.sendText(admin, "/bots");
        await bot.pressButton(admin, childLabel);
        await bot.pressButton(admin, en.modulesButton);
        await bot.pressButton(admin, `⬜ ${pingLocales.en.section}`);

        assert.deepEqual(await bot.botsRegistry.modulesOf(childId), ["ping"]);
        assert.ok(
            (await bot.readButtonLabels(admin.id)).includes(
                `✅ ${pingLocales.en.section}`,
            ),
        );

        await bot.pressButton(admin, `✅ ${pingLocales.en.section}`);

        assert.deepEqual(await bot.botsRegistry.modulesOf(childId), []);
    });

    void it("picks what /start opens in one bot only, and forgets a module that is turned off", async (t) => {
        const bot = await buildBot(t, {
            plugins: [
                pingHandlersPlugin,
                pokerRoomsRepositoryPlugin,
                pokerRoomsServicePlugin,
                pokerHandlersPlugin,
            ],
        });
        const admin = buildTelegramPrivateChat({ id: 987657021 });
        const player = buildTelegramPrivateChat({ id: 987657022 });
        const actor = await allowAdmin(bot, admin);
        const childId = await addChild(bot, actor);
        const pokerTitle = pokerLocales.en.section;

        await bot.botsService.toggleModule(actor, childId, "poker");
        await bot.sendText(admin, "/bots");
        await bot.pressButton(admin, childLabel);
        await bot.pressButton(admin, en.startModuleButton);

        assert.deepEqual(await bot.readButtonLabels(admin.id), [
            `⚪ ${pokerTitle}`,
            `🔘 ${en.startWelcomeButton}`,
            en.backButton,
        ]);

        await bot.pressButton(admin, `⚪ ${pokerTitle}`);

        assert.equal(
            (await bot.telegramBots.find(childId))?.startModule,
            "poker",
        );
        assert.ok(
            (await bot.readButtonLabels(admin.id)).includes(`🔘 ${pokerTitle}`),
        );

        for (const botId of [childId, testBotId]) {
            await testMongo.mongo.collection("users").insertOne(
                buildUserEntity({
                    botId,
                    telegramId: String(player.id),
                    grants: [pokerJoinGrant],
                }),
            );
            nextUpdateId += 1;
            await sendTo(bot, botId, player, "/start", nextUpdateId);
        }

        assert.ok(
            readTextsOf(bot.childApis.get("42"), player)
                .at(-1)
                ?.includes(pokerLocales.en.listEmpty),
        );
        assert.deepEqual(readTextsOf(bot.telegramApiService, player), [
            telegramLocales.en.welcome,
        ]);

        await bot.botsService.toggleModule(actor, childId, "poker");

        assert.equal(
            (await bot.telegramBots.find(childId))?.startModule,
            undefined,
        );
        assert.equal(
            (await bot.botsService.setStartModule(actor, childId, "poker"))
                ?.startModule,
            undefined,
        );
    });

    void it("picks the menu button of a bot and gives the commands back when the module is turned off", async (t) => {
        const bot = await buildBot(t, { plugins: [clickerHandlersPlugin] });
        const admin = buildTelegramPrivateChat({ id: 987657025 });
        const actor = await allowAdmin(bot, admin);
        const childId = await addChild(bot, actor);
        const clickerTitle = clickerLocales.en.section;
        const readButtons = () =>
            bot.childApis
                .get("42")
                ?.setChatMenuButton.mock.calls.map(
                    ({ arguments: [args] }) => args.menu_button,
                );

        await bot.botsService.toggleModule(actor, childId, clickerModule);
        await bot.sendText(admin, "/bots");
        await bot.pressButton(admin, childLabel);
        await bot.pressButton(admin, en.menuButtonButton);

        assert.deepEqual(await bot.readButtonLabels(admin.id), [
            `⚪ ${clickerTitle}`,
            `🔘 ${en.menuButtonCommandsButton}`,
            en.backButton,
        ]);
        assert.deepEqual(readButtons(), []);

        await bot.pressButton(admin, `⚪ ${clickerTitle}`);
        await bot.pressButton(admin, `🔘 ${clickerTitle}`);

        assert.equal(
            (await bot.telegramBots.find(childId))?.menuButtonModule,
            clickerModule,
        );
        assert.deepEqual(readButtons(), [
            {
                type: "web_app",
                text: clickerLocales.en.menuButton,
                web_app: { url: "https://foo.bar/clicker/?bot=42" },
            },
        ]);

        await bot.botsService.toggleModule(actor, childId, clickerModule);

        assert.equal(
            (await bot.telegramBots.find(childId))?.menuButtonModule,
            undefined,
        );
        assert.deepEqual(readButtons()?.at(-1), { type: "commands" });
        assert.equal(
            (
                await bot.botsService.setMenuButtonModule(
                    actor,
                    childId,
                    clickerModule,
                )
            )?.menuButtonModule,
            undefined,
        );
    });

    void it("gives the commands back on start when the menu button is removed from a stopped bot", async (t) => {
        const bot = await buildBot(t, { plugins: [clickerHandlersPlugin] });
        const admin = buildTelegramPrivateChat({ id: 987657026 });
        const actor = await allowAdmin(bot, admin);
        const childId = await addChild(bot, actor);

        await bot.botsService.toggleModule(actor, childId, clickerModule);
        await bot.botsService.setMenuButtonModule(
            actor,
            childId,
            clickerModule,
        );
        await bot.botsService.stop(actor, childId);
        await bot.botsService.setMenuButtonModule(actor, childId, null);

        assert.deepEqual(readMenuButtonTypes(bot), ["web_app"]);

        await bot.botsService.start(actor, childId);

        assert.deepEqual(readMenuButtonTypes(bot), ["web_app", "commands"]);
    });

    void it("sets the menu button again when its module is turned off after Commands was picked", async (t) => {
        const bot = await buildBot(t, { plugins: [clickerHandlersPlugin] });
        const admin = buildTelegramPrivateChat({ id: 987657028 });
        const actor = await allowAdmin(bot, admin);
        const childId = await addChild(bot, actor);

        await bot.botsService.toggleModule(actor, childId, clickerModule);
        await bot.botsService.setMenuButtonModule(
            actor,
            childId,
            clickerModule,
        );
        await bot.botsService.setMenuButtonModule(actor, childId, null);

        assert.deepEqual(readMenuButtonTypes(bot), ["web_app", "commands"]);

        await bot.botsService.toggleModule(actor, childId, clickerModule);

        assert.deepEqual(readMenuButtonTypes(bot), [
            "web_app",
            "commands",
            "commands",
        ]);
    });

    void it("gives the commands back when the command menu fails after the module is turned off", async (t) => {
        const bot = await buildBot(t, { plugins: [clickerHandlersPlugin] });
        const admin = buildTelegramPrivateChat({ id: 987657029 });
        const actor = await allowAdmin(bot, admin);
        const childId = await addChild(bot, actor);

        await bot.botsService.toggleModule(actor, childId, clickerModule);
        await bot.botsService.setMenuButtonModule(
            actor,
            childId,
            clickerModule,
        );
        t.mock.method(
            bot.app.getDecorator<TelegramCommandMenus>("telegramCommandMenus"),
            "syncBotById",
            async () => {
                throw new Error("The command menu failed");
            },
        );

        await assert.rejects(
            bot.botsService.toggleModule(actor, childId, clickerModule),
            /The command menu failed/,
        );

        assert.deepEqual(
            bot.childApis.get("42")?.setChatMenuButton.mock.calls.at(-1)
                ?.arguments[0].menu_button,
            { type: "commands" },
        );
    });

    void it("leaves the menu button of a bot alone when Commands is picked before any module", async (t) => {
        const bot = await buildBot(t, { plugins: [clickerHandlersPlugin] });
        const admin = buildTelegramPrivateChat({ id: 987657027 });
        const actor = await allowAdmin(bot, admin);
        const childId = await addChild(bot, actor);

        await bot.botsService.toggleModule(actor, childId, clickerModule);
        await bot.botsService.setMenuButtonModule(actor, childId, null);
        await bot.botsService.stop(actor, childId);
        await bot.botsService.start(actor, childId);

        assert.equal(
            bot.childApis.get("42")?.setChatMenuButton.mock.callCount(),
            0,
        );
    });

    void it("changes nothing when the start module that is set is picked again", async (t) => {
        const logs = createLoggerCollector();
        const bot = await buildBot(t, {
            logger: logs.logger,
            plugins: [
                pokerRoomsRepositoryPlugin,
                pokerRoomsServicePlugin,
                pokerHandlersPlugin,
            ],
        });
        const admin = buildTelegramPrivateChat({ id: 987657023 });
        const actor = await allowAdmin(bot, admin);
        const childId = await addChild(bot, actor);
        const pokerTitle = pokerLocales.en.section;

        await bot.botsService.toggleModule(actor, childId, "poker");
        await bot.sendText(admin, "/bots");
        await bot.pressButton(admin, childLabel);
        await bot.pressButton(admin, en.startModuleButton);
        await bot.pressButton(admin, `⚪ ${pokerTitle}`);
        await bot.pressButton(admin, `🔘 ${pokerTitle}`);

        assert.equal(
            (await bot.telegramBots.find(childId))?.startModule,
            "poker",
        );
        assert.equal(
            logs
                .readEntries()
                .filter(({ msg }) => msg === "Bot start module changed").length,
            1,
        );
    });

    void it("keeps no start module when the module is turned off while it is picked", async (t) => {
        const bot = await buildBot(t, {
            plugins: [
                pokerRoomsRepositoryPlugin,
                pokerRoomsServicePlugin,
                pokerHandlersPlugin,
            ],
        });
        const actor = await allowAdmin(
            bot,
            buildTelegramPrivateChat({ id: 987657024 }),
        );
        const childId = await addChild(bot, actor);

        await bot.botsService.toggleModule(actor, childId, "poker");

        const findOneById = bot.botsRepository.findOneById.bind(
            bot.botsRepository,
        );

        t.mock.method(
            bot.botsRepository,
            "findOneById",
            async (botId: string) => {
                const found = await findOneById(botId);

                await bot.botsRepository.toggleModule(
                    childId,
                    "poker",
                    new Date(),
                );

                return found;
            },
            { times: 1 },
        );

        const picked = await bot.botsService.setStartModule(
            actor,
            childId,
            "poker",
        );

        assert.ok(picked);
        assert.equal(picked.startModule, undefined);
        assert.deepEqual(picked.modules, []);
    });

    void it("puts /start into the command menu of a bot when it opens a module", async (t) => {
        const bot = await buildBot(t, {
            plugins: [
                pokerRoomsRepositoryPlugin,
                pokerRoomsServicePlugin,
                pokerHandlersPlugin,
            ],
        });
        const actor = await allowAdmin(
            bot,
            buildTelegramPrivateChat({ id: 987657023 }),
        );
        const childId = await addChild(bot, actor);
        const defaultGrants = bot.settingsService.find("access.defaultGrants");

        assert.ok(defaultGrants);

        await bot.botsService.toggleModule(actor, childId, "poker");
        await bot.settingsService.write(
            buildUserEntity({ botId: childId, grants: [adminGrant] }),
            defaultGrants,
            [pokerJoinGrant],
        );
        await setTestBotAutoBan(bot.app, childId, false);
        await bot.botsService.setStartModule(actor, childId, "poker");

        assert.deepEqual(
            bot.childApis
                .get("42")
                ?.setMyCommands.mock.calls.at(-1)
                ?.arguments[0].commands.map(({ command }) => command),
            ["start", "cancel", "poker"],
        );
    });

    void it("stops a bot after a second press, removes its webhook and serves it no more", async (t) => {
        const bot = await buildBot(t);
        const admin = buildTelegramPrivateChat({ id: 987657005 });
        const actor = await allowAdmin(bot, admin);

        const childId = await addChild(bot, actor);

        await bot.sendText(admin, "/bots");
        await bot.pressButton(admin, childLabel);
        await bot.pressButton(admin, en.stopButton);

        assert.ok(await bot.telegramBots.find(childId));

        await bot.pressButton(admin, en.confirmStopButton);

        assert.equal(await bot.telegramBots.find(childId), undefined);
        assert.equal(
            bot.childApis.get("42")?.deleteWebhook.mock.callCount(),
            1,
        );
        assert.ok(
            (await bot.readMessageTexts(admin.id))
                .at(-1)
                ?.includes(en.statusStopped),
        );
    });

    void it("takes a new token of the same Telegram bot and sets its webhook again", async (t) => {
        const bot = await buildBot(t);
        const admin = buildTelegramPrivateChat({ id: 987657021 });
        const actor = await allowAdmin(bot, admin);
        const childId = await addChild(bot, actor);
        const newToken = "42:DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD";
        const childApi = bot.childApis.get("42");

        await bot.sendText(admin, "/bots");
        await bot.pressButton(admin, childLabel);
        await bot.pressButton(admin, en.tokenButton);
        await bot.sendText(admin, newToken);

        assert.equal((await bot.botsRegistry.find(childId))?.token, newToken);
        assert.equal(childApi?.setWebhook.mock.callCount(), 2);
        assert.ok(bot.readSentTexts().includes(en.tokenReplaced));
    });

    void it("starts a stopped bot again and serves it", async (t) => {
        const bot = await buildBot(t);
        const admin = buildTelegramPrivateChat({ id: 987657022 });
        const actor = await allowAdmin(bot, admin);
        const childId = await addChild(bot, actor);

        await bot.botsService.stop(actor, childId);
        await bot.sendText(admin, "/bots");
        await bot.pressButton(admin, childLabel);
        await bot.pressButton(admin, en.startButton);

        assert.ok(await bot.telegramBots.find(childId));
        assert.equal(
            (await bot.botsRepository.findOneById(childId))?.disabledAt,
            undefined,
        );
        assert.equal(bot.childApis.get("42")?.setWebhook.mock.callCount(), 2);
    });

    void it("sets the webhook of a bot again on a press", async (t) => {
        const bot = await buildBot(t);
        const admin = buildTelegramPrivateChat({ id: 987657023 });
        const actor = await allowAdmin(bot, admin);

        await addChild(bot, actor);
        await bot.sendText(admin, "/bots");
        await bot.pressButton(admin, childLabel);
        await bot.pressButton(admin, en.webhookButton);

        assert.equal(bot.childApis.get("42")?.setWebhook.mock.callCount(), 2);
    });

    void it("shows the last error of a webhook with its time", async (t) => {
        const bot = await buildBot(t);
        const admin = buildTelegramPrivateChat({ id: 987657024 });
        const actor = await allowAdmin(bot, admin);
        const errorDate = new Date("2026-11-20T10:15:00.000Z");

        await addChild(bot, actor);
        bot.childApis
            .get("42")
            ?.getWebhookInfo.mock.mockImplementation(async () => ({
                ok: true,
                result: {
                    url: "https://example.org/hook",
                    has_custom_certificate: false,
                    pending_update_count: 0,
                    last_error_date: errorDate.getTime() / 1000,
                    last_error_message: "Connection <refused>",
                },
            }));
        await bot.sendText(admin, "/bots");
        await bot.pressButton(admin, childLabel);

        assert.ok(
            (await bot.readMessageTexts(admin.id))
                .at(-1)
                ?.includes(
                    "Webhook: last error 2026-11-20: Connection &lt;refused&gt;",
                ),
        );
    });

    void it("offers no owner link for a stopped bot and redraws an open one as unavailable", async (t) => {
        const bot = await buildBot(t);
        const admin = buildTelegramPrivateChat({ id: 987657007 });
        const actor = await allowAdmin(bot, admin);

        await bot.sendText(admin, "/bots");
        await bot.pressButton(admin, en.addButton);
        await bot.sendText(admin, childToken);

        const childId = await readChildId(bot);

        await bot.botsService.stop(actor, childId);
        await bot.telegramChats.idle();

        assert.ok(
            (await bot.readMessageTexts(admin.id))
                .at(-1)
                ?.includes(en.ownerInviteUnavailable),
        );
        assert.equal(
            await bot.botsService.replaceOwnerInvite(actor, childId),
            null,
        );
        assert.equal(
            await testMongo.mongo
                .collection("invites")
                .countDocuments({ botId: childId }),
            1,
        );

        await bot.pressButton(admin, en.backButton);
        await bot.pressButton(admin, childLabel);

        assert.ok(
            !(await bot.readButtonLabels(admin.id)).includes(
                en.ownerInviteButton,
            ),
        );
    });

    void it("shows the owner link without a request to Telegram", async (t) => {
        const bot = await buildBot(t);
        const admin = buildTelegramPrivateChat({ id: 987657008 });
        const actor = await allowAdmin(bot, admin);

        const childId = await addChild(bot, actor);

        bot.childApis.get("42")?.getMe.mock.mockImplementation(async () => {
            throw new Error("connect ECONNREFUSED api.telegram.org");
        });
        await bot.cache.delete("telegram:42:username");
        await bot.sendText(admin, "/bots");
        await bot.pressButton(admin, childLabel);
        await bot.pressButton(admin, en.ownerInviteButton);

        const invite = await testMongo.mongo
            .collection("invites")
            .findOne({ botId: childId }, { sort: { createdAt: -1 } });

        assert.ok(invite);
        assert.ok(
            (await bot.readMessageTexts(admin.id))
                .at(-1)
                ?.includes(
                    `https://t.me/child_42_bot?start=invite_${String(invite.token)}`,
                ),
        );
    });

    void it("revokes the older owner links of a bot when it creates a new one", async (t) => {
        const logs = createLoggerCollector();
        const bot = await buildBot(t, { logger: logs.logger });
        const admin = buildTelegramPrivateChat({ id: 987657009 });
        const actor = await allowAdmin(bot, admin);

        const childId = await addChild(bot, actor);

        await bot.sendText(admin, "/bots");
        await bot.pressButton(admin, childLabel);
        await bot.pressButton(admin, en.ownerInviteButton);

        const invites = await testMongo.mongo
            .collection("invites")
            .find({ botId: childId }, { sort: { createdAt: 1 } })
            .toArray();

        assert.equal(invites.length, 2);
        assert.ok(invites[0]?.revokedAt);
        assert.equal(invites[1]?.revokedAt, undefined);
        assert.deepEqual(
            logs
                .readEntries()
                .filter(({ msg }) => msg === "Owner invite created")
                .map(({ botId, revoked }) => ({ botId, revoked })),
            [
                { botId: childId, revoked: 0 },
                { botId: childId, revoked: 1 },
            ],
        );
    });

    void it("moves a bot to another Telegram bot after a second press and keeps its users and its id", async (t) => {
        const bot = await buildBot(t);
        const admin = buildTelegramPrivateChat({ id: 987657009 });
        const owner = buildTelegramPrivateChat({ id: 987657010 });
        const actor = await allowAdmin(bot, admin);
        const result = await bot.botsService.add(actor, childToken);

        assert.equal(result.status, "added");

        const childId = result.bot._id;
        const link = { name: "invite", value: "token" };

        nextUpdateId += 1;
        await sendTo(
            bot,
            childId,
            owner,
            `/start invite_${result.ownerInvite.token}`,
            nextUpdateId,
        );

        assert.ok(
            (
                await bot.telegramBotService.resolveDeepLinkUrl(childId, link)
            ).includes("child_42_bot"),
        );

        await bot.sendText(admin, "/bots");
        await bot.pressButton(admin, childLabel);
        await bot.pressButton(admin, en.moveButton);
        await bot.pressButton(admin, en.confirmMoveButton);
        await bot.sendText(admin, otherToken);

        const moved = await bot.botsRepository.findOneById(childId);
        const user = await bot.usersRepository.findOneByTelegramId(
            childId,
            String(owner.id),
        );

        assert.equal(moved?.telegramId, "44");
        assert.equal(moved.username, "child_44_bot");
        assert.equal((await bot.botsRegistry.find(childId))?.telegramId, "44");
        assert.deepEqual(user?.grants, [adminGrant]);
        assert.equal(
            bot.childApis.get("42")?.deleteWebhook.mock.callCount(),
            1,
        );
        assert.deepEqual(
            bot.childApis
                .get("44")
                ?.setWebhook.mock.calls.map(
                    ({ arguments: [args] }) => args.url,
                ),
            [
                resolveTelegramWebhookUrl(
                    bot.app.getDecorator<Env>("config"),
                    "44",
                ),
            ],
        );
        assert.ok((await bot.readMessageTexts(admin.id)).includes(en.botMoved));

        await sendTo(bot, childId, owner, "/start", nextUpdateId);

        assert.deepEqual(readTextsOf(bot.childApis.get("44"), owner), [
            telegramLocales.en.welcome,
        ]);
        assert.ok(
            (
                await bot.telegramBotService.resolveDeepLinkUrl(childId, link)
            ).includes("child_44_bot"),
        );
        assert.equal(await bot.telegramBots.findByTelegramId("42"), undefined);
        assert.equal(
            (await bot.telegramBots.findByTelegramId("44"))?.id,
            childId,
        );
    });
});

function readMenuButtonTypes(bot: BotsBot): (string | undefined)[] {
    return (
        bot.childApis
            .get("42")
            ?.setChatMenuButton.mock.calls.map(
                ({ arguments: [args] }) => args.menu_button?.type,
            ) ?? []
    );
}

function buildBot(
    t: TestContext,
    options: Partial<Parameters<typeof buildBotsBot>[0]> = {},
): Promise<BotsBot> {
    return buildBotsBot({
        testMongo,
        t,
        env: { BOTS_ENCRYPTION_KEY: randomBytes(32).toString("base64") },
        ...options,
    });
}

async function addChild(bot: BotsBot, actor: UserEntity): Promise<string> {
    const result = await bot.botsService.add(actor, childToken);

    assert.equal(result.status, "added");

    return result.bot._id;
}

async function readChildId(bot: BotsBot): Promise<string> {
    const child = await bot.botsRepository.findOneByTelegramId("42");

    assert.ok(child);

    return child._id;
}

async function allowAdmin(
    bot: BotsBot,
    chat: Chat.PrivateChat,
): Promise<UserEntity> {
    await bot.allowUser(chat.id, [adminGrant]);

    const user = await bot.usersRepository.findOneByTelegramId(
        testBotId,
        String(chat.id),
    );

    assert.ok(user);

    return user;
}

async function sendTo(
    bot: BotsBot,
    botId: string,
    chat: Chat.PrivateChat,
    text: string,
    updateId: number,
): Promise<void> {
    await bot.telegramUpdateHandler.handle(
        await bot.telegramBots.get(botId),
        buildTelegramCommandUpdate(chat, text, {
            update_id: updateId,
            message_id: updateId,
        }),
    );
}

function readTextsOf(
    api: TelegramApiServiceMock | undefined,
    chat: Chat.PrivateChat,
): string[] {
    return (api?.sendMessage.mock.calls ?? [])
        .map(({ arguments: [args] }) => args)
        .filter(({ chat_id: chatId }) => chatId === chat.id)
        .map(({ text }) => text);
}

function readDeletedIds(bot: BotsBot): number[] {
    return [
        ...bot.telegramApiService.deleteMessage.mock.calls.map(
            ({ arguments: [args] }) => args.message_id,
        ),
        ...bot.telegramApiService.deleteMessages.mock.calls.flatMap(
            ({ arguments: [args] }) => args.message_ids,
        ),
    ];
}
