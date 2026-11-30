import { FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { Env } from "../../../env.js";
import { AccessService } from "../access/access-service.js";
import { I18nService } from "../i18n-service.js";
import { TelegramMenuButtons } from "../telegram/telegram-menu-buttons.js";
import { TelegramRouter } from "../telegram/telegram-router.js";
import {
    TelegramStartEntries,
    TelegramStartHandler,
} from "../telegram/telegram-start-entries.js";
import { resolveWebappUrl } from "../webapp/webapp-url.js";
import { clickerLocales } from "./clicker-locales.js";

export interface ClickerSubjects {
    Clicker: never;
}

export const clickerModule = "clicker";
export const clickerPlayGrant = "clicker.play";

export default fp(
    async function (fastify: FastifyInstance) {
        const access = fastify
            .getDecorator<AccessService>("accessService")
            .subjects<ClickerSubjects>();
        const config = fastify.getDecorator<Env>("config");
        const router = fastify.getDecorator<TelegramRouter>("telegramRouter");
        const canPlay = access.guard("use", "Clicker");

        fastify
            .getDecorator<I18nService>("i18nService")
            .addLocales("clicker", clickerLocales);

        access.register(
            {
                name: clickerModule,
                title: (t) => t("clicker:section"),
                grants: [
                    {
                        name: clickerPlayGrant,
                        title: (t) => t("clicker:playGrant"),
                        define: ({ can }) => {
                            can("use", "Clicker");
                        },
                    },
                ],
            },
            { subjects: ["Clicker"] },
        );

        const openClicker: TelegramStartHandler = async (ctx) => {
            await ctx.reply(ctx.t("clicker:playText"), {
                reply_markup: {
                    inline_keyboard: [
                        [
                            {
                                text: ctx.t("clicker:playButton"),
                                web_app: {
                                    url: resolveWebappUrl(
                                        config,
                                        clickerModule,
                                        ctx.bot.telegramId,
                                    ),
                                },
                            },
                        ],
                    ],
                },
            });
        };

        router.command("play", openClicker, {
            guard: canPlay,
            description: (t) => t("clicker:command"),
        });
        fastify
            .getDecorator<TelegramStartEntries>("telegramStartEntries")
            .register(clickerModule, openClicker, {
                description: (t) => t("clicker:command"),
                guard: canPlay,
            });
        fastify
            .getDecorator<TelegramMenuButtons>("telegramMenuButtons")
            .register(clickerModule, {
                text: (t) => t("clicker:menuButton"),
                url: (bot) =>
                    resolveWebappUrl(config, clickerModule, bot.telegramId),
            });
    },
    {
        name: "clicker-handlers",
        dependencies: [
            "@fastify/env",
            "access-service",
            "i18n-service",
            "telegram-menu-buttons",
            "telegram-router",
            "telegram-start-entries",
        ],
    },
);
