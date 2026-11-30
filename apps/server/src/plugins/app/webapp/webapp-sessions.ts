import { Type } from "@sinclair/typebox";
import { FastifyBaseLogger, FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { ObjectId } from "mongodb";
import { createHash, randomBytes } from "node:crypto";
import { AppLogger } from "../app-logger.js";
import { BotsRegistry } from "../bots/bots-registry.js";
import { CacheService } from "../cache-service.js";
import { resolveLanguage } from "../i18n-service.js";
import { TelegramMetrics } from "../telegram/telegram-metrics.js";
import { UserEntity } from "../users/user-entity.js";
import { UsersRepository } from "../users/users-repository.js";
import { UsersService } from "../users/users-service.js";
import { checkWebappInitData } from "./webapp-init-data.js";

export const webappSessionIdleTtlMilliseconds = 60 * 60 * 1000;
export const webappSessionMaxAgeMilliseconds = 24 * 60 * 60 * 1000;

const sessionSchema = Type.Object({
    userId: Type.String(),
    expiresAt: Type.Number(),
});
const tokenPattern = /^(\d{1,20})\.[\w-]{43}$/;

export class WebappSessions {
    private readonly botsRegistry: BotsRegistry;
    private readonly usersService: UsersService;
    private readonly usersRepository: UsersRepository;
    private readonly cache: CacheService;
    private readonly telegramMetrics: TelegramMetrics;
    private readonly log: FastifyBaseLogger;

    constructor(
        botsRegistry: BotsRegistry,
        usersService: UsersService,
        usersRepository: UsersRepository,
        cache: CacheService,
        telegramMetrics: TelegramMetrics,
        log: FastifyBaseLogger,
    ) {
        this.botsRegistry = botsRegistry;
        this.usersService = usersService;
        this.usersRepository = usersRepository;
        this.cache = cache;
        this.telegramMetrics = telegramMetrics;
        this.log = log;
    }

    async open(
        botTelegramId: string,
        initData: string,
    ): Promise<string | undefined> {
        const bot = await this.botsRegistry.findByTelegramId(botTelegramId);

        if (!bot) {
            return undefined;
        }

        const now = new Date();
        const check = checkWebappInitData(initData, bot.token, now);

        if (check.status === "invalid") {
            this.log.info(
                { botId: bot.id, reason: check.reason },
                "Webapp init data rejected",
            );
            return undefined;
        }

        const { user, isCreated } =
            await this.usersService.findOrCreateByTelegramId({
                botId: bot.id,
                telegramId: String(check.user.id),
                languageCode: resolveLanguage(check.user.language_code),
                firstName: check.user.first_name,
                username: check.user.username,
            });

        if (isCreated) {
            this.telegramMetrics.recordUserCreated();
            this.log.info(
                { botId: bot.id, userId: user._id, isBanned: user.isBanned },
                "User created",
            );
        }

        const token = `${bot.telegramId}.${randomBytes(32).toString("base64url")}`;

        await this.cache.set(
            sessionKeyOf(bot.telegramId, token),
            {
                userId: user._id.toHexString(),
                expiresAt: now.getTime() + webappSessionMaxAgeMilliseconds,
            },
            { ttlMilliseconds: webappSessionIdleTtlMilliseconds },
        );
        this.log.info(
            { botId: bot.id, userId: user._id },
            "Webapp session opened",
        );

        return token;
    }

    async find(token: string): Promise<UserEntity | undefined> {
        const [, botTelegramId] = tokenPattern.exec(token) ?? [];

        if (botTelegramId === undefined) {
            return undefined;
        }

        const key = sessionKeyOf(botTelegramId, token);
        const session = await this.cache.get(key, sessionSchema);
        const remainingMilliseconds = (session?.expiresAt ?? 0) - Date.now();

        if (!session || remainingMilliseconds <= 0) {
            return undefined;
        }

        const [bot, user] = await Promise.all([
            this.botsRegistry.findByTelegramId(botTelegramId),
            this.usersRepository.findOneById(new ObjectId(session.userId)),
        ]);

        if (!bot || user?.botId !== bot.id) {
            return undefined;
        }

        await this.cache.expire(
            key,
            Math.min(webappSessionIdleTtlMilliseconds, remainingMilliseconds),
        );

        return user;
    }
}

function sessionKeyOf(botTelegramId: string, token: string): string {
    return `telegram:${botTelegramId}:webapp:session:${createHash("sha256").update(token).digest("base64url")}`;
}

export default fp(
    async function (fastify: FastifyInstance) {
        fastify.decorate(
            "webappSessions",
            new WebappSessions(
                fastify.getDecorator<BotsRegistry>("botsRegistry"),
                fastify.getDecorator<UsersService>("usersService"),
                fastify.getDecorator<UsersRepository>("usersRepository"),
                fastify.getDecorator<CacheService>("cache"),
                fastify.getDecorator<TelegramMetrics>("telegramMetrics"),
                fastify
                    .getDecorator<AppLogger>("appLogger")
                    .child({ module: "webapp" }),
            ),
        );
    },
    {
        name: "webapp-sessions",
        dependencies: [
            "app-logger",
            "bots-registry",
            "cache",
            "telegram-metrics",
            "users-repository",
            "users-service",
        ],
    },
);
