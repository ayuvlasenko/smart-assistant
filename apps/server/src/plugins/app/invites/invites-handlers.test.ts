import { Chat } from "@grammyjs/types";
import assert from "node:assert/strict";
import { describe, it, TestContext } from "node:test";
import {
    buildInvitesBot,
    createInviteAs,
    InvitesBot,
} from "../../../test/invites-bot.js";
import { useTestMongo } from "../../../test/mongo.js";
import { setTestBotModules } from "../../../test/telegram-bot-service-helper.js";
import {
    buildTelegramCommandUpdate,
    buildTelegramPrivateChat,
    testBotId,
} from "../../../test/telegram-fixtures.js";
import { buildUserEntity } from "../../../test/user-fixtures.js";
import { adminGrant } from "../access/access-service.js";
import { pingGrant } from "../ping/ping-handlers.js";
import pokerHandlersPlugin, {
    pokerJoinGrant,
} from "../poker/poker-handlers.js";
import { pokerLocales } from "../poker/poker-locales.js";
import pokerRoomsRepositoryPlugin from "../poker/poker-rooms-repository.js";
import pokerRoomsServicePlugin from "../poker/poker-rooms-service.js";
import { telegramLocales } from "../telegram/telegram-locales.js";
import { InvitesSubjects } from "./invite-entity.js";
import { invitesLocales } from "./invites-locales.js";

const testMongo = useTestMongo();
let strangerUpdateId = 100_000;

const en = invitesLocales.en;

void describe("Invites bootstrap", () => {
    void it("makes the first user of INVITE_TOKEN an admin and closes the token", async (t) => {
        const bot = await buildBot(t, { INVITE_TOKEN: "bootstrap-token" });
        const first = buildTelegramPrivateChat({ id: 987654801 });
        const second = buildTelegramPrivateChat({ id: 987654802 });
        const third = buildTelegramPrivateChat({ id: 987654803 });

        await sendAsStranger(bot, first, "/start invite_bootstrap-token");
        await sendAsStranger(bot, second, "/start invite_bootstrap-token");
        await sendAsStranger(bot, third, "/start invite_wrong-token");

        const admin = await bot.usersRepository.findOneByTelegramId(
            testBotId,
            String(first.id),
        );

        assert.equal(admin?.isBanned, false);
        assert.deepEqual(admin.grants, [adminGrant]);
        assert.equal(
            (
                await bot.usersRepository.findOneByTelegramId(
                    testBotId,
                    String(second.id),
                )
            )?.isBanned,
            true,
        );
        assert.deepEqual(readSentTextsTo(bot, first), [
            telegramLocales.en.welcome,
        ]);
        assert.deepEqual(readSentTextsTo(bot, second), [en.inviteUnavailable]);
        assert.deepEqual(readSentTextsTo(bot, third), []);
        assert.deepEqual(readChatCommands(bot, first), [
            "cancel",
            "ping",
            "invites",
        ]);
    });
});

void describe("Invites and the start module", () => {
    void it("opens the start module of the bot for a user whose invite gives the access to it", async (t) => {
        const bot = await buildInvitesBot({
            testMongo,
            t,
            plugins: [
                pokerRoomsRepositoryPlugin,
                pokerRoomsServicePlugin,
                pokerHandlersPlugin,
            ],
        });
        const guest = buildTelegramPrivateChat({ id: 987654841 });
        const pinger = buildTelegramPrivateChat({ id: 987654842 });
        const admin = buildUserEntity({ grants: [adminGrant] });
        await bot.botsRepository.setStartModule(
            bot.botsRegistry.rootId,
            "poker",
            new Date(),
        );

        const pokerInvite = await createInviteAs(bot, admin, {
            grants: [pokerJoinGrant],
        });
        const pingInvite = await createInviteAs(bot, admin, {
            grants: [pingGrant],
        });

        await sendAsStranger(bot, guest, `/start invite_${pokerInvite.token}`);
        await sendAsStranger(bot, pinger, `/start invite_${pingInvite.token}`);

        const guestTexts = readSentTextsTo(bot, guest);

        assert.equal(guestTexts.length, 2);
        assert.equal(guestTexts[0], telegramLocales.en.welcome);
        assert.ok(guestTexts[1]?.includes(pokerLocales.en.listEmpty));
        assert.deepEqual(readSentTextsTo(bot, pinger), [
            telegramLocales.en.welcome,
        ]);
    });
});

void describe("Invites scenes", () => {
    void it("keeps /invites away from a user without access", async (t) => {
        const bot = await buildBot(t);
        const chat = buildTelegramPrivateChat({ id: 987654811 });

        await bot.sendText(chat, "/invites");

        assert.deepEqual(bot.readSentTexts(), []);
        assert.equal(
            bot.telegramApiService.sendRichMessage.mock.callCount(),
            0,
        );
    });

    void it("creates an invite with the chosen access, limit and expiry", async (t) => {
        const bot = await buildBot(t);
        const admin = buildTelegramPrivateChat({ id: 987654812 });

        await bot.allowUser(admin.id, [adminGrant]);
        await createInviteThroughForm(bot, admin);

        const [invite] = await testMongo.mongo
            .collection("invites")
            .find()
            .toArray();
        const sevenDays = 7 * 24 * 60 * 60 * 1000;

        assert.ok(invite);
        assert.deepEqual(invite.grants, [pingGrant]);
        assert.equal(invite.maxUses, 3);
        assert.ok(
            Math.abs(
                (invite.expiresAt as Date).getTime() - Date.now() - sevenDays,
            ) < 60_000,
        );
        const messages = await bot.readMessageTexts(admin.id);

        assert.equal(messages.length, 1);
        assert.ok(messages[0]?.includes(en.inviteTitle));
        assert.match(
            readCopyTexts(bot).at(-1) ?? "",
            new RegExp(`\\?start=invite_${String(invite.token)}$`),
        );
        assert.ok(bot.readSentTexts().includes(en.limitPrompt));
    });

    void it("refuses to create an invite without access", async (t) => {
        const bot = await buildBot(t);
        const admin = buildTelegramPrivateChat({ id: 987654813 });

        await bot.allowUser(admin.id, [adminGrant]);
        await bot.sendText(admin, "/invites");
        await bot.pressButton(admin, en.newInviteButton);
        await bot.pressButton(admin, en.createButton);

        assert.equal(
            await testMongo.mongo.collection("invites").countDocuments(),
            0,
        );
        assert.equal(
            bot.telegramApiService.answerCallbackQuery.mock.calls.at(-1)
                ?.arguments[0].text,
            en.noAccessSelected,
        );
    });

    void it("ignores an old grant button of a module that was turned off", async (t) => {
        const bot = await buildBot(t);
        const admin = buildTelegramPrivateChat({ id: 987654832 });

        await bot.allowUser(admin.id, [adminGrant]);
        await bot.sendText(admin, "/invites");
        await bot.pressButton(admin, en.newInviteButton);
        await bot.pressButton(admin, en.accessButton);
        await bot.pressButton(admin, "Ping (0/1)");
        await setTestBotModules(bot.app, bot.botsRegistry.rootId, ["poker"]);
        await bot.pressButton(admin, "⬜ Use /ping");

        const [message] = await bot.readMessageTexts(admin.id);

        assert.ok(message?.includes(en.nothingSelected));
        assert.ok(message?.includes(en.sectionMissing));
        assert.deepEqual(await bot.readButtonLabels(admin.id), [en.backButton]);
    });

    void it("drops a chosen grant of a module that was turned off when the invite is created", async (t) => {
        const bot = await buildBot(t);
        const admin = buildTelegramPrivateChat({ id: 987654833 });

        await bot.allowUser(admin.id, [adminGrant]);
        await bot.sendText(admin, "/invites");
        await bot.pressButton(admin, en.newInviteButton);
        await bot.pressButton(admin, en.accessButton);
        await bot.pressButton(admin, "Ping (0/1)");
        await bot.pressButton(admin, "⬜ Use /ping");
        await bot.pressButton(admin, en.backButton);
        await bot.pressButton(admin, en.backButton);
        await setTestBotModules(bot.app, bot.botsRegistry.rootId, ["poker"]);
        await bot.pressButton(admin, en.createButton);

        const [message] = await bot.readMessageTexts(admin.id);

        assert.equal(
            await testMongo.mongo.collection("invites").countDocuments(),
            0,
        );
        assert.equal(
            bot.telegramApiService.answerCallbackQuery.mock.calls.at(-1)
                ?.arguments[0].text,
            en.accessNotAllowed,
        );
        assert.ok(message?.includes(en.nothingSelected));
    });

    void it("lets a stranger in through the link and redraws the invite of the admin", async (t) => {
        const bot = await buildBot(t);
        const admin = buildTelegramPrivateChat({ id: 987654814 });
        const guest = buildTelegramPrivateChat({ id: 987654815 });
        const outsider = buildTelegramPrivateChat({ id: 987654816 });

        await bot.allowUser(admin.id, [adminGrant]);
        await createInviteThroughForm(bot, admin);

        const token = await readInviteToken();

        await sendAsStranger(bot, guest, `/start invite_${token}`);
        await bot.telegramChats.idle();
        await bot.sendText(guest, "/ping");
        await bot.sendText(outsider, "/ping");

        assert.deepEqual(readSentTextsTo(bot, guest), [
            telegramLocales.en.welcome,
            "pong",
        ]);
        assert.deepEqual(readSentTextsTo(bot, outsider), []);
        assert.ok(
            (await bot.readMessageTexts(admin.id)).at(-1)?.includes("1/3"),
        );

        await bot.pressButton(admin, "👥 Users (1)");

        assert.ok(
            (await bot.readMessageTexts(admin.id))
                .at(-1)
                ?.includes("user @user"),
        );
    });

    void it("redraws the invite list of another admin and leaves other screens alone", async (t) => {
        const bot = await buildBot(t);
        const author = buildTelegramPrivateChat({ id: 987654824 });
        const watcher = buildTelegramPrivateChat({ id: 987654825 });
        const drafter = buildTelegramPrivateChat({ id: 987654826 });
        const guest = buildTelegramPrivateChat({ id: 987654827 });

        await bot.allowUser(author.id, [adminGrant]);
        await bot.allowUser(watcher.id, [adminGrant]);
        await bot.allowUser(drafter.id, [adminGrant]);
        await createInviteThroughForm(bot, author);
        await bot.sendText(watcher, "/invites");
        await bot.sendText(drafter, "/invites");
        await bot.pressButton(drafter, en.newInviteButton);

        const draftEdits = countEditsIn(bot, drafter);

        await sendAsStranger(
            bot,
            guest,
            `/start invite_${await readInviteToken()}`,
        );
        await bot.telegramChats.idle();

        assert.ok(
            (await bot.readMessageTexts(author.id)).at(-1)?.includes("1/3"),
        );
        assert.ok(
            (await bot.readMessageTexts(watcher.id)).at(-1)?.includes("1/3"),
        );
        assert.equal(countEditsIn(bot, drafter), draftEdits);
    });

    void it("redraws the invite list of another admin when an invite is created or revoked", async (t) => {
        const bot = await buildBot(t);
        const author = buildTelegramPrivateChat({ id: 987654828 });
        const watcher = buildTelegramPrivateChat({ id: 987654829 });

        await bot.allowUser(author.id, [adminGrant]);
        await bot.allowUser(watcher.id, [adminGrant]);
        await bot.sendText(watcher, "/invites");
        await createInviteThroughForm(bot, author);
        await bot.telegramChats.idle();

        assert.ok(
            (await bot.readMessageTexts(watcher.id)).at(-1)?.includes("🟢 0/3"),
        );

        await bot.pressButton(author, en.revokeButton);
        await bot.pressButton(author, en.confirmRevokeButton);
        await bot.telegramChats.idle();

        assert.ok(
            (await bot.readMessageTexts(watcher.id)).at(-1)?.includes("⛔ 0/3"),
        );
    });

    void it("adds the access of an invite to a user who is already in", async (t) => {
        const bot = await buildBot(t);
        const admin = buildTelegramPrivateChat({ id: 987654817 });
        const member = buildTelegramPrivateChat({ id: 987654818 });

        await bot.allowUser(admin.id, [adminGrant]);
        await createInviteThroughForm(bot, admin);
        await bot.sendText(member, `/start invite_${await readInviteToken()}`);
        await bot.sendText(member, "/ping");

        assert.deepEqual(readSentTextsTo(bot, member), [
            en.accessUpdated,
            "pong",
        ]);
        assert.deepEqual(readChatCommands(bot, member), ["cancel", "ping"]);
    });

    void it("revokes an invite after a confirmation", async (t) => {
        const bot = await buildBot(t);
        const admin = buildTelegramPrivateChat({ id: 987654819 });
        const guest = buildTelegramPrivateChat({ id: 987654820 });

        await bot.allowUser(admin.id, [adminGrant]);
        await createInviteThroughForm(bot, admin);
        await bot.pressButton(admin, en.revokeButton);

        assert.equal(
            (await testMongo.mongo.collection("invites").findOne())?.revokedAt,
            undefined,
        );
        assert.deepEqual(
            readLastEditedRow(bot).map(({ text, style }) => ({ text, style })),
            [
                { text: en.backButton, style: undefined },
                { text: en.confirmRevokeButton, style: "danger" },
            ],
        );

        await bot.pressButton(admin, en.confirmRevokeButton);
        await sendAsStranger(
            bot,
            guest,
            `/start invite_${await readInviteToken()}`,
        );

        assert.ok(
            (await testMongo.mongo.collection("invites").findOne())?.revokedAt,
        );
        assert.deepEqual(readSentTextsTo(bot, guest), [en.inviteUnavailable]);
        assert.ok(
            (await bot.readMessageTexts(admin.id))
                .at(-1)
                ?.includes(invitesLocales.en.statusRevoked),
        );
    });

    void it("forgets a pending revoke after a look at the users of the invite", async (t) => {
        const bot = await buildBot(t);
        const admin = buildTelegramPrivateChat({ id: 987654830 });
        const guest = buildTelegramPrivateChat({ id: 987654831 });

        await bot.allowUser(admin.id, [adminGrant]);
        await createInviteThroughForm(bot, admin);
        await sendAsStranger(
            bot,
            guest,
            `/start invite_${await readInviteToken()}`,
        );
        await bot.telegramChats.idle();
        await bot.pressButton(admin, en.revokeButton);
        await bot.pressButton(admin, "👥 Users (1)");
        await bot.pressButton(admin, en.backButton);

        assert.ok(
            (await bot.readButtonLabels(admin.id)).includes(en.revokeButton),
        );

        await bot.pressButton(admin, en.revokeButton);

        assert.equal(
            (await testMongo.mongo.collection("invites").findOne())?.revokedAt,
            undefined,
        );
    });

    void it("hides the create and revoke buttons from a user who can only read invites", async (t) => {
        const bot = await buildBot(t);
        const admin = buildTelegramPrivateChat({ id: 987654822 });
        const reader = buildTelegramPrivateChat({ id: 987654823 });

        bot.accessService.subjects<InvitesSubjects>().register({
            name: "test",
            title: () => "Test",
            grants: [
                {
                    name: "test.reader",
                    title: () => "Reader",
                    define: ({ can }) => {
                        can("read", "Invite");
                    },
                },
            ],
        });

        await bot.allowUser(admin.id, [adminGrant]);
        await createInviteThroughForm(bot, admin);
        await bot.allowUser(reader.id);
        await testMongo.mongo
            .collection("users")
            .updateOne(
                { telegramId: String(reader.id) },
                { $set: { grants: ["test.reader"] } },
            );
        await bot.sendText(reader, "/invites");

        await assert.rejects(
            bot.pressButton(reader, en.newInviteButton),
            /Expected a/,
        );

        await bot.pressButton(reader, "#1 🟢 0/3");

        await assert.rejects(
            bot.pressButton(reader, en.revokeButton),
            /Expected a/,
        );
    });

    void it("navigates between the list and an invite in one message", async (t) => {
        const bot = await buildBot(t);
        const admin = buildTelegramPrivateChat({ id: 987654821 });

        await bot.allowUser(admin.id, [adminGrant]);
        await createInviteThroughForm(bot, admin);
        await bot.pressButton(admin, en.backButton);

        const [list = "", ...rest] = await bot.readMessageTexts(admin.id);

        assert.ok(list.includes(en.listTitle));
        assert.ok(list.includes("0/3"));
        assert.deepEqual(rest, []);

        await bot.pressButton(admin, "#1 🟢 0/3");

        assert.ok(
            (await bot.readMessageTexts(admin.id))
                .at(-1)
                ?.includes(en.inviteTitle),
        );

        await bot.sendText(admin, "/invites");

        const messages = await bot.readMessageTexts(admin.id);

        assert.equal(messages.length, 1);
        assert.ok(messages[0]?.includes(en.inviteTitle));
    });
});

function buildBot(
    t: TestContext,
    env: Record<string, string> = {},
): Promise<InvitesBot> {
    return buildInvitesBot({ testMongo, t, env });
}

async function createInviteThroughForm(
    bot: InvitesBot,
    admin: Chat.PrivateChat,
): Promise<void> {
    await bot.sendText(admin, "/invites");
    await bot.pressButton(admin, en.newInviteButton);
    await bot.pressButton(admin, en.accessButton);
    await bot.pressButton(admin, "Ping (0/1)");
    await bot.pressButton(admin, "⬜ Use /ping");
    await bot.pressButton(admin, en.backButton);
    await bot.pressButton(admin, en.backButton);
    await bot.pressButton(admin, en.limitButton);
    await bot.sendText(admin, "3");
    await bot.pressButton(admin, en.validForButton);
    await bot.pressButton(admin, en.sevenDays);
    await bot.pressButton(admin, en.createButton);
}

async function readInviteToken(): Promise<string> {
    const invite = await testMongo.mongo.collection("invites").findOne();

    assert.ok(invite);

    return String(invite.token);
}

async function sendAsStranger(
    bot: InvitesBot,
    chat: Chat.PrivateChat,
    text: string,
): Promise<void> {
    strangerUpdateId += 1;

    await bot.telegramUpdateHandler.handle(
        await bot.telegramBots.root(),
        buildTelegramCommandUpdate(chat, text, {
            update_id: strangerUpdateId,
        }),
    );
}

function readSentTextsTo(bot: InvitesBot, chat: Chat.PrivateChat): string[] {
    return bot.telegramApiService.sendMessage.mock.calls
        .map((call) => call.arguments[0])
        .filter(({ chat_id: chatId }) => chatId === chat.id)
        .map(({ text }) => text);
}

function countEditsIn(bot: InvitesBot, chat: Chat.PrivateChat): number {
    return bot.telegramApiService.editMessageText.mock.calls.filter(
        (call) => call.arguments[0].chat_id === chat.id,
    ).length;
}

function readCopyTexts(bot: InvitesBot): string[] {
    const texts: string[] = [];

    const calls = [
        ...bot.telegramApiService.sendMessage.mock.calls,
        ...bot.telegramApiService.editMessageText.mock.calls,
    ];

    for (const call of calls) {
        const markup = call.arguments[0].reply_markup;

        if (!markup || !("inline_keyboard" in markup)) {
            continue;
        }

        for (const button of markup.inline_keyboard.flat()) {
            if ("copy_text" in button) {
                texts.push(button.copy_text.text);
            }
        }
    }

    return texts;
}

function readChatCommands(
    bot: InvitesBot,
    chat: Chat.PrivateChat,
): string[] | undefined {
    return bot.telegramApiService.setMyCommands.mock.calls
        .map((call) => call.arguments[0])
        .filter(
            ({ scope }) => scope?.type === "chat" && scope.chat_id === chat.id,
        )
        .at(-1)
        ?.commands.map(({ command }) => command);
}

function readLastEditedRow(
    bot: InvitesBot,
): { text: string; style?: string }[] {
    const markup =
        bot.telegramApiService.editMessageText.mock.calls.at(-1)?.arguments[0]
            .reply_markup;

    return markup && "inline_keyboard" in markup
        ? (markup.inline_keyboard.at(-1) ?? [])
        : [];
}
