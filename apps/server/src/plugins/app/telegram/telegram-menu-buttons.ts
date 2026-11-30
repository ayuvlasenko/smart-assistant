import { MenuButton } from "@grammyjs/types";
import { Type } from "@sinclair/typebox";
import { FastifyBaseLogger, FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { createHash } from "node:crypto";
import { AppLogger } from "../app-logger.js";
import { CacheService } from "../cache-service.js";
import { defaultLanguage, I18nService, Translate } from "../i18n-service.js";
import { LockOptions, LockService } from "../lock-service.js";
import { TelegramBot, TelegramBots } from "./telegram-bots.js";
import { unwrapTelegramResponse } from "./telegram-errors.js";

export interface TelegramMenuButtonEntry {
    text: (t: Translate) => string;
    url: (bot: TelegramBot) => string;
}

const menuButtonHashTtlMilliseconds = 30 * 24 * 60 * 60 * 1000;
const menuButtonLockOptions: LockOptions = {
    name: "telegram_menu_button",
    ttlMilliseconds: 30_000,
    maxHoldMilliseconds: 5 * 60 * 1000,
};
const commandsButton: MenuButton = { type: "commands" };

export class TelegramMenuButtons {
    private readonly entries = new Map<string, TelegramMenuButtonEntry>();
    private readonly telegramBots: TelegramBots;
    private readonly cache: CacheService;
    private readonly lockService: LockService;
    private readonly i18nService: I18nService;
    private readonly log: FastifyBaseLogger;

    constructor(
        telegramBots: TelegramBots,
        cache: CacheService,
        lockService: LockService,
        i18nService: I18nService,
        log: FastifyBaseLogger,
    ) {
        this.telegramBots = telegramBots;
        this.cache = cache;
        this.lockService = lockService;
        this.i18nService = i18nService;
        this.log = log;
    }

    register(module: string, entry: TelegramMenuButtonEntry): void {
        if (this.entries.has(module)) {
            throw new Error(
                `Telegram menu button of the module "${module}" is already registered`,
            );
        }

        this.entries.set(module, entry);
    }

    listModules(): string[] {
        return [...this.entries.keys()];
    }

    async refresh(bot: TelegramBot): Promise<void> {
        await this.withLock(bot, async (current) => {
            const button = this.buttonOf(current);

            if (button) {
                await this.set(current, button);
            }
        });
    }

    async syncBot(bot: TelegramBot): Promise<void> {
        await this.withLock(bot, async (current) => {
            const button = this.buttonOf(current);
            const hash = await this.cache.get(keyOf(current), Type.String());

            if (button && hash !== hashOf(current, button)) {
                await this.set(current, button);
            }
        });
    }

    async apply(bot: TelegramBot): Promise<void> {
        await this.withLock(bot, async (current) => {
            await this.set(current, this.buttonOf(current) ?? commandsButton);
        });
    }

    private buttonOf(bot: TelegramBot): MenuButton | undefined {
        const entry =
            bot.menuButtonModule === undefined
                ? undefined
                : this.entries.get(bot.menuButtonModule);

        return (
            entry && {
                type: "web_app",
                text: entry.text(this.i18nService.getT(defaultLanguage)),
                web_app: { url: entry.url(bot) },
            }
        );
    }

    private async withLock(
        bot: TelegramBot,
        update: (current: TelegramBot) => Promise<void>,
    ): Promise<void> {
        const lock = await this.lockService.acquire(
            `${keyOf(bot)}:lock`,
            menuButtonLockOptions,
        );

        try {
            await update((await this.telegramBots.find(bot.id)) ?? bot);
        } finally {
            await lock[Symbol.asyncDispose]();
        }
    }

    private async set(bot: TelegramBot, button: MenuButton): Promise<void> {
        await this.cache.delete(keyOf(bot));
        unwrapTelegramResponse(
            "setChatMenuButton",
            await bot.api.setChatMenuButton({ menu_button: button }),
        );
        await this.cache.set(keyOf(bot), hashOf(bot, button), {
            ttlMilliseconds: menuButtonHashTtlMilliseconds,
        });
        this.log.info(
            { botId: bot.id, menuButton: button.type },
            "Telegram menu button set successfully",
        );
    }
}

function keyOf(bot: TelegramBot): string {
    return `telegram:${bot.telegramId}:menu-button`;
}

function hashOf(bot: TelegramBot, button: MenuButton): string {
    return createHash("sha256")
        .update(JSON.stringify({ telegramId: bot.telegramId, button }))
        .digest("base64url");
}

export default fp(
    async function (fastify: FastifyInstance) {
        fastify.decorate(
            "telegramMenuButtons",
            new TelegramMenuButtons(
                fastify.getDecorator<TelegramBots>("telegramBots"),
                fastify.getDecorator<CacheService>("cache"),
                fastify.getDecorator<LockService>("lockService"),
                fastify.getDecorator<I18nService>("i18nService"),
                fastify
                    .getDecorator<AppLogger>("appLogger")
                    .child({ module: "telegram" }),
            ),
        );
    },
    {
        name: "telegram-menu-buttons",
        dependencies: [
            "app-logger",
            "cache",
            "i18n-service",
            "lock-service",
            "telegram-bots",
        ],
    },
);
