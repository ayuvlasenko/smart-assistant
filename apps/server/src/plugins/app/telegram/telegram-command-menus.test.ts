import { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout } from "node:timers/promises";
import { Env } from "../../../env.js";
import { createLoggerCollector } from "../../../test/logger-collector.js";
import { useTestMongo } from "../../../test/mongo.js";
import { buildTelegramApiServiceMock } from "../../../test/telegram-api-service-mock.js";
import {
    buildTelegramBotServiceTestApp,
    BuildTelegramBotServiceTestAppOptions,
    buildTwoBotsTestApp,
} from "../../../test/telegram-bot-service-helper.js";
import { buildUserEntity } from "../../../test/user-fixtures.js";
import { Language } from "../i18n-service.js";
import { UserEntity } from "../users/user-entity.js";
import { TelegramGuard } from "./telegram-guard.js";
import { telegramLocales } from "./telegram-locales.js";
import { TelegramStartEntries } from "./telegram-start-entries.js";

const testMongo = useTestMongo();

void describe("TelegramCommandMenus on start", () => {
    void it("sets localized commands for every language on production", async (t) => {
        const { telegramApiService, telegramBotService } =
            await buildTelegramBotServiceTestApp({
                testMongo,
                t,
                autoBan: false,
                registerRoutes: (router) => {
                    router.command("help", async () => undefined, {
                        description: (translate) =>
                            translate("telegram:nothingToCancel"),
                    });
                },
            });

        await telegramBotService.setUpOnStart();

        assert.deepEqual(
            telegramApiService.setMyCommands.mock.calls.map(
                (call) => call.arguments,
            ),
            [
                [{ commands: buildExpectedCommands("en") }],
                ...(["en", "uk", "ru"] as const).map((language) => [
                    {
                        commands: buildExpectedCommands(language),
                        language_code: language,
                    },
                ]),
            ],
        );
    });

    void it("sets the menus of the other bots when one bot fails", async (t) => {
        const logs = createLoggerCollector();
        const failing = buildTelegramApiServiceMock({ t });

        failing.setMyCommands.mock.mockImplementation(async () => ({
            ok: false,
            error_code: 401,
            description: "Unauthorized",
        }));

        const { botsRegistry, child, telegramBotService } =
            await buildTwoBotsTestApp({
                testMongo,
                t,
                autoBan: false,
                telegramApiService: failing,
                logger: logs.logger,
            });

        await telegramBotService.setUpOnStart();

        assert.equal(failing.setMyCommands.mock.callCount(), 1);
        assert.equal(child.setMyCommands.mock.callCount(), 4);
        assert.ok(
            logs
                .readEntries()
                .some(
                    (entry) =>
                        entry.msg ===
                            "Failed to set the commands of a bot on start" &&
                        entry.botId === botsRegistry.rootId,
                ),
        );
    });

    void it("doesn't touch commands on preview", async (t) => {
        const { telegramApiService, telegramBotService } =
            await buildTelegramBotServiceTestApp({
                testMongo,
                t,
                environment: "preview",
            });

        await telegramBotService.setUpOnStart();

        assert.equal(telegramApiService.setMyCommands.mock.callCount(), 0);
    });
});

void describe("TelegramCommandMenus chat menus", () => {
    void it("keeps guarded commands out of the menu on start", async (t) => {
        const { telegramApiService, telegramBotService } =
            await buildTelegramBotServiceTestApp(buildMenuAppOptions(t));

        await telegramBotService.setUpOnStart();

        assert.deepEqual(
            telegramApiService.setMyCommands.mock.calls[0]?.arguments[0]
                .commands,
            buildExpectedCommands("en"),
        );
    });

    void it("sets the menu of the bot on start only when it changed", async (t) => {
        const { telegramApiService, telegramBotService } =
            await buildTelegramBotServiceTestApp(buildMenuAppOptions(t));

        await telegramBotService.setUpOnStart();
        await telegramBotService.setUpOnStart();

        assert.equal(telegramApiService.setMyCommands.mock.callCount(), 4);
    });

    void it("sets the menus of the bot once when two pods start together", async (t) => {
        const first = await buildTelegramBotServiceTestApp(
            buildMenuAppOptions(t),
        );
        const second = await buildTelegramBotServiceTestApp({
            ...buildMenuAppOptions(t),
            env: {
                RESOURCE_NAME:
                    first.app.getDecorator<Env>("config").RESOURCE_NAME,
            },
        });

        await Promise.all([
            first.telegramCommandMenus.syncBot(await first.telegramBots.root()),
            second.telegramCommandMenus.syncBot(
                await second.telegramBots.root(),
            ),
        ]);

        assert.equal(
            first.telegramApiService.setMyCommands.mock.callCount() +
                second.telegramApiService.setMyCommands.mock.callCount(),
            4,
        );
    });

    void it("sets every menu of the bot again after a refresh that failed in the middle", async (t) => {
        const {
            telegramApiService,
            telegramBotService,
            telegramBots,
            telegramCommandMenus,
        } = await buildTelegramBotServiceTestApp(buildMenuAppOptions(t));

        await telegramBotService.setUpOnStart();
        telegramApiService.setMyCommands.mock.mockImplementationOnce(
            async () => ({
                ok: false,
                error_code: 500,
                description: "Internal Server Error",
            }),
            5,
        );

        await assert.rejects(
            telegramCommandMenus.refresh(await telegramBots.root()),
        );
        await telegramBotService.setUpOnStart();

        assert.equal(telegramApiService.setMyCommands.mock.callCount(), 10);
    });

    void it("sets the newer menus last when two refreshes of a bot overlap", async (t) => {
        const {
            botsRegistry,
            botsRepository,
            telegramApiService,
            telegramBots,
            telegramCommandMenus,
        } = await buildTelegramBotServiceTestApp({
            ...buildMenuAppOptions(t),
            plugins: [registerStartEntry("ping")],
        });
        const entered = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        const newerCalled = Promise.withResolvers<void>();

        telegramApiService.setMyCommands.mock.mockImplementationOnce(
            async () => {
                entered.resolve();
                await gate.promise;

                return { ok: true, result: true };
            },
            0,
        );
        telegramApiService.setMyCommands.mock.mockImplementationOnce(
            async () => {
                newerCalled.resolve();

                return { ok: true, result: true };
            },
            1,
        );

        const older = telegramCommandMenus.refresh(await telegramBots.root());

        await entered.promise;
        await botsRepository.setStartModule(
            botsRegistry.rootId,
            "ping",
            new Date(),
        );

        const newer = telegramCommandMenus.refresh(await telegramBots.root());

        await Promise.race([newerCalled.promise, setTimeout(300)]);
        gate.resolve();
        await Promise.all([older, newer]);

        assert.deepEqual(
            telegramApiService.setMyCommands.mock.calls
                .slice(-4)
                .map((call) => call.arguments[0].commands[0]?.command),
            ["start", "start", "start", "start"],
        );
    });

    void it("builds the menus from the bot as it is once the refresh holds the lock", async (t) => {
        const {
            botsRegistry,
            botsRepository,
            telegramApiService,
            telegramBots,
            telegramCommandMenus,
        } = await buildTelegramBotServiceTestApp({
            ...buildMenuAppOptions(t),
            plugins: [registerStartEntry("ping")],
        });
        const snapshot = await telegramBots.root();

        await botsRepository.setStartModule(
            botsRegistry.rootId,
            "ping",
            new Date(),
        );
        await telegramCommandMenus.refresh(snapshot);

        assert.deepEqual(
            telegramApiService.setMyCommands.mock.calls.map(
                (call) => call.arguments[0].commands[0]?.command,
            ),
            ["start", "start", "start", "start"],
        );
    });

    void it("leaves a user whose commands are the menu of the bot without a chat menu", async (t) => {
        const { telegramApiService, telegramCommandMenus } =
            await buildTelegramBotServiceTestApp(buildMenuAppOptions(t));
        const user = await insertUser({ telegramId: "987654602" });

        await telegramCommandMenus.syncUser(user);

        assert.equal(telegramApiService.setMyCommands.mock.callCount(), 0);
        assert.equal(telegramApiService.deleteMyCommands.mock.callCount(), 0);
        assert.equal((await readUser(user)).commandMenu, undefined);
    });

    void it("counts a set menu, an unchanged one and a removed one", async (t) => {
        const { metrics, telegramCommandMenus } =
            await buildTelegramBotServiceTestApp(buildMenuAppOptions(t));
        const user = await insertUser({
            telegramId: "987654609",
            grants: ["vip"],
        });

        await telegramCommandMenus.syncUser(user);
        await telegramCommandMenus.syncUser(await readUser(user));
        await telegramCommandMenus.syncUser({
            ...(await readUser(user)),
            grants: [],
        });

        const output = await metrics.metrics();

        for (const result of ["set", "unchanged", "removed"]) {
            assert.match(
                output,
                new RegExp(
                    `^telegram_command_menu_syncs_total\\{result="${result}"\\} 1$`,
                    "m",
                ),
            );
        }
    });

    void it("sets the commands that the user's grants allow in the user's language for the chat", async (t) => {
        const { telegramApiService, telegramCommandMenus } =
            await buildTelegramBotServiceTestApp(buildMenuAppOptions(t));

        await telegramCommandMenus.syncUser(
            await insertUser({
                telegramId: "987654601",
                languageCode: "uk",
                grants: ["vip"],
            }),
        );

        assert.deepEqual(
            telegramApiService.setMyCommands.mock.calls.map(
                (call) => call.arguments,
            ),
            [
                [
                    {
                        commands: [
                            ...buildExpectedCommands("uk"),
                            {
                                command: "secret",
                                description: telegramLocales.uk.error,
                            },
                        ],
                        scope: { type: "chat", chat_id: 987654601 },
                    },
                ],
            ],
        );
    });

    void it("sets the chat commands again only when they change", async (t) => {
        const { telegramApiService, telegramCommandMenus } =
            await buildTelegramBotServiceTestApp(buildMenuAppOptions(t));
        const user = await insertUser({
            telegramId: "987654603",
            grants: ["vip"],
        });

        await telegramCommandMenus.syncUser(user);
        await telegramCommandMenus.syncUser(await readUser(user));
        await telegramCommandMenus.syncUser({
            ...(await readUser(user)),
            languageCode: "ru",
        });

        assert.deepEqual(
            telegramApiService.setMyCommands.mock.calls.map(
                (call) => call.arguments[0].commands[0]?.description,
            ),
            [
                telegramLocales.en.cancelCommand,
                telegramLocales.ru.cancelCommand,
            ],
        );
    });

    void it("removes the chat menu when the commands of the user become the menu of the bot", async (t) => {
        const { telegramApiService, telegramCommandMenus } =
            await buildTelegramBotServiceTestApp(buildMenuAppOptions(t));
        const user = await insertUser({
            telegramId: "987654607",
            grants: ["vip"],
        });

        await telegramCommandMenus.syncUser(user);
        await telegramCommandMenus.syncUser({
            ...(await readUser(user)),
            grants: [],
        });

        assert.deepEqual(
            telegramApiService.deleteMyCommands.mock.calls.map(
                (call) => call.arguments,
            ),
            [[{ scope: { type: "chat", chat_id: 987654607 } }]],
        );
        assert.equal((await readUser(user)).commandMenu, undefined);
    });

    void it("removes the chat menu that a user got before the bot had a menu of its own", async (t) => {
        const { telegramApiService, telegramCommandMenus } =
            await buildTelegramBotServiceTestApp(buildMenuAppOptions(t));
        const user = await insertUser({
            telegramId: "987654608",
            commandMenu: "unknown",
        });

        await telegramCommandMenus.syncUser(user);

        assert.equal(telegramApiService.deleteMyCommands.mock.callCount(), 1);
        assert.equal((await readUser(user)).commandMenu, undefined);
    });

    void it("puts /start first in the menus of a bot once it has a start module", async (t) => {
        const { botsRegistry, botsRepository, telegramBotService, ...app } =
            await buildTelegramBotServiceTestApp({
                ...buildMenuAppOptions(t),
                plugins: [registerStartEntry("ping")],
            });
        const readFirstCommands = () =>
            app.telegramApiService.setMyCommands.mock.calls.map((call) => [
                call.arguments[0].language_code,
                call.arguments[0].commands[0],
            ]);

        await telegramBotService.setUpOnStart();
        await botsRepository.setStartModule(
            botsRegistry.rootId,
            "ping",
            new Date(),
        );
        await telegramBotService.setUpOnStart();

        assert.deepEqual(readFirstCommands().slice(4), [
            [
                undefined,
                { command: "start", description: telegramLocales.en.welcome },
            ],
            ...(["en", "uk", "ru"] as const).map((language) => [
                language,
                {
                    command: "start",
                    description: telegramLocales[language].welcome,
                },
            ]),
        ]);
    });

    void it("keeps /start out of the menu when the guard of the start entry refuses the user", async (t) => {
        const {
            botsRegistry,
            botsRepository,
            telegramBotService,
            telegramCommandMenus,
            ...app
        } = await buildTelegramBotServiceTestApp({
            ...buildMenuAppOptions(t),
            plugins: [
                registerStartEntry("ping", (user) =>
                    user.grants.includes("vip"),
                ),
            ],
        });
        const user = await insertUser({
            telegramId: "987654611",
            grants: ["vip"],
        });
        const readCommands = () =>
            app.telegramApiService.setMyCommands.mock.calls.map((call) =>
                call.arguments[0].commands.map(({ command }) => command),
            );

        await botsRepository.setStartModule(
            botsRegistry.rootId,
            "ping",
            new Date(),
        );
        await telegramBotService.setUpOnStart();
        await telegramCommandMenus.syncUser(user);

        assert.deepEqual(readCommands(), [
            ...Array.from({ length: 4 }, () => ["cancel", "help"]),
            ["start", "cancel", "help", "secret"],
        ]);
    });

    void it("removes the chat menu of a user who was banned", async (t) => {
        const { telegramApiService, telegramCommandMenus } =
            await buildTelegramBotServiceTestApp(buildMenuAppOptions(t));
        const user = await insertUser({
            telegramId: "987654612",
            grants: ["vip"],
        });

        await telegramCommandMenus.syncUser(user);
        await telegramCommandMenus.syncUser({
            ...(await readUser(user)),
            isBanned: true,
        });

        assert.deepEqual(
            telegramApiService.deleteMyCommands.mock.calls.map(
                (call) => call.arguments,
            ),
            [[{ scope: { type: "chat", chat_id: 987654612 } }]],
        );
        assert.equal((await readUser(user)).commandMenu, undefined);
    });

    void it("doesn't set chat commands for banned users", async (t) => {
        const { telegramApiService, telegramCommandMenus } =
            await buildTelegramBotServiceTestApp(buildMenuAppOptions(t));

        await telegramCommandMenus.syncUser(
            await insertUser({
                telegramId: "987654604",
                isBanned: true,
                grants: ["vip"],
            }),
        );

        assert.equal(telegramApiService.setMyCommands.mock.callCount(), 0);
    });

    void it("sets the menu of the bot on preview when the webhook is refreshed and keeps a chat menu that did not change", async (t) => {
        const { telegramApiService, telegramBotService, telegramCommandMenus } =
            await buildTelegramBotServiceTestApp({
                ...buildMenuAppOptions(t),
                environment: "preview",
            });
        const user = await insertUser({
            telegramId: "987654605",
            grants: ["vip"],
        });
        const readScopes = () =>
            telegramApiService.setMyCommands.mock.calls.map(
                (call) => call.arguments[0].scope?.type ?? "default",
            );

        await telegramCommandMenus.syncUser(user);
        await telegramBotService.refreshWebhooks();
        await telegramBotService.refreshWebhooks();
        await telegramCommandMenus.syncUser(await readUser(user));

        assert.deepEqual(readScopes(), [
            "chat",
            ...Array.from({ length: 8 }, () => "default"),
        ]);
    });

    void it("logs a rejected chat menu, keeps going and tries again next time", async (t) => {
        const logs = createLoggerCollector();
        const telegramApiService = buildTelegramApiServiceMock({ t });
        const { telegramCommandMenus } = await buildTelegramBotServiceTestApp({
            ...buildMenuAppOptions(t),
            telegramApiService,
            logger: logs.logger,
        });
        const user = await insertUser({
            telegramId: "987654606",
            grants: ["vip"],
        });

        telegramApiService.setMyCommands.mock.mockImplementationOnce(
            async () => ({
                ok: false,
                error_code: 400,
                description: "Bad Request",
            }),
        );

        await telegramCommandMenus.syncUser(user);
        await telegramCommandMenus.syncUser(await readUser(user));

        assert.equal(telegramApiService.setMyCommands.mock.callCount(), 2);
        assert.ok(
            logs
                .readEntries()
                .some(
                    (entry) =>
                        entry.msg === "Failed to set telegram chat commands",
                ),
        );
    });
    void it("counts a failed sync of an update and resolves when a guard of a command fails", async (t) => {
        const {
            metrics,
            telegramApiService,
            telegramBots,
            telegramCommandMenus,
        } = await buildTelegramBotServiceTestApp({
            ...buildMenuAppOptions(t),
            registerRoutes: (router) => {
                router.command("broken", async () => undefined, {
                    description: (translate) => translate("telegram:error"),
                    guard: () => Promise.reject(new Error("guard failed")),
                });
            },
        });

        await telegramCommandMenus.sync(
            await telegramBots.root(),
            await insertUser({ telegramId: "987654611" }),
        );

        assert.equal(telegramApiService.setMyCommands.mock.callCount(), 0);
        assert.match(
            await metrics.metrics(),
            /^telegram_command_menu_syncs_total\{result="failed"\} 1$/m,
        );
    });
});

void describe("TelegramCommandMenus of a bot that bans its newcomers", () => {
    void it("shows newcomers no menu, because they can run no command", async (t) => {
        const { telegramApiService, telegramBotService } =
            await buildTelegramBotServiceTestApp({
                ...buildMenuAppOptions(t),
                autoBan: true,
            });

        await telegramBotService.setUpOnStart();

        assert.equal(telegramApiService.setMyCommands.mock.callCount(), 0);
        assert.deepEqual(
            telegramApiService.deleteMyCommands.mock.calls.map(
                (call) => call.arguments[0].language_code,
            ),
            [undefined, "en", "uk", "ru"],
        );
    });

    void it("gives a user with access a menu of the chat", async (t) => {
        const { telegramApiService, telegramCommandMenus } =
            await buildTelegramBotServiceTestApp({
                ...buildMenuAppOptions(t),
                autoBan: true,
            });
        const user = await insertUser({ telegramId: "987654613" });

        await telegramCommandMenus.syncUser(user);

        assert.deepEqual(
            telegramApiService.setMyCommands.mock.calls.map(
                (call) => call.arguments,
            ),
            [
                [
                    {
                        commands: buildExpectedCommands("en"),
                        scope: { type: "chat", chat_id: 987654613 },
                    },
                ],
            ],
        );
        assert.notEqual((await readUser(user)).commandMenu, undefined);
    });
});

async function insertUser(overrides: Partial<UserEntity>): Promise<UserEntity> {
    const user = buildUserEntity(overrides);

    await testMongo.mongo.collection<UserEntity>("users").insertOne(user);

    return user;
}

async function readUser({ _id }: UserEntity): Promise<UserEntity> {
    const user = await testMongo.mongo
        .collection<UserEntity>("users")
        .findOne({ _id });

    assert.ok(user);

    return user;
}

function buildMenuAppOptions(
    t: BuildTelegramBotServiceTestAppOptions["t"],
): BuildTelegramBotServiceTestAppOptions {
    return {
        testMongo,
        t,
        autoBan: false,
        registerRoutes: (router) => {
            router.command("help", async () => undefined, {
                description: (translate) =>
                    translate("telegram:nothingToCancel"),
            });
            router.command("secret", async () => undefined, {
                description: (translate) => translate("telegram:error"),
                guard: (user) => user.grants.includes("vip"),
            });
        },
    };
}

function registerStartEntry(
    module: string,
    guard?: TelegramGuard,
): FastifyPluginAsync {
    return fp(
        async (fastify) => {
            fastify
                .getDecorator<TelegramStartEntries>("telegramStartEntries")
                .register(module, async () => undefined, {
                    description: (translate) => translate("telegram:welcome"),
                    guard,
                });
        },
        { dependencies: ["telegram-start-entries"] },
    );
}

function buildExpectedCommands(language: Language) {
    return [
        {
            command: "cancel",
            description: telegramLocales[language].cancelCommand,
        },
        {
            command: "help",
            description: telegramLocales[language].nothingToCancel,
        },
    ];
}
