import { FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { Collection, Filter, ObjectId } from "mongodb";
import {
    createdStamp,
    updateStampStage,
    withUpdateStamp,
} from "../../../entity.js";
import { isDuplicateKeyError, readMongoDb } from "../../external/mongo.js";
import { BotEntity, EncryptedBotToken, newRootBotId } from "./bot-entity.js";
import { BotTelegramIdTakenError } from "./bots-errors.js";

export type BotData = Pick<BotEntity, "telegramId" | "username" | "token"> &
    Partial<Pick<BotEntity, "createdBy">>;

export interface RootBot {
    bot: BotEntity;
    previousTelegramId?: string;
}

export class BotsRepository {
    private readonly bots: Collection<BotEntity>;

    constructor(bots: Collection<BotEntity>) {
        this.bots = bots;
    }

    findAll(): Promise<BotEntity[]> {
        return this.bots.find().sort({ createdAt: 1 }).toArray();
    }

    findOneById(_id: string): Promise<BotEntity | null> {
        return this.bots.findOne({ _id });
    }

    findOneByTelegramId(telegramId: string): Promise<BotEntity | null> {
        return this.bots.findOne({ telegramId });
    }

    async ensureRoot(telegramId: string, now: Date): Promise<RootBot> {
        const known =
            (await this.bots.findOneAndUpdate(
                { telegramId, isRoot: { $ne: true } },
                withUpdateStamp({ $set: { isRoot: true } }, now),
                { returnDocument: "after" },
            )) ?? (await this.bots.findOne({ telegramId }));

        if (known) {
            await this.bots.updateMany(
                { _id: { $ne: known._id }, isRoot: true },
                withUpdateStamp({ $unset: { isRoot: "" } }, now),
            );

            return { bot: known };
        }

        const previous = await this.bots.findOneAndUpdate(
            { isRoot: true },
            withUpdateStamp({ $set: { telegramId } }, now),
            { returnDocument: "before" },
        );

        if (previous) {
            return {
                bot: { ...previous, telegramId },
                previousTelegramId: previous.telegramId,
            };
        }

        return { bot: await this.createRoot(telegramId, now) };
    }

    async createIfMissing(
        { telegramId, ...data }: BotData,
        now: Date,
    ): Promise<BotEntity | null> {
        const fields = {
            ...data,
            _id: new ObjectId().toHexString(),
            modules: [],
            ...createdStamp(now),
        };
        const result = await this.bots.updateOne(
            { telegramId },
            { $setOnInsert: fields },
            { upsert: true },
        );

        return result.upsertedCount ? { ...fields, telegramId } : null;
    }

    toggleModule(
        _id: string,
        module: string,
        now: Date,
    ): Promise<BotEntity | null> {
        return this.bots.findOneAndUpdate(
            { _id },
            [
                {
                    $set: {
                        modules: {
                            $cond: [
                                { $in: [module, "$modules"] },
                                { $setDifference: ["$modules", [module]] },
                                { $concatArrays: ["$modules", [module]] },
                            ],
                        },
                        startModule: keepUnlessTurnedOff(
                            "$startModule",
                            module,
                        ),
                        menuButtonModule: keepUnlessTurnedOff(
                            "$menuButtonModule",
                            module,
                        ),
                    },
                },
                updateStampStage(now),
            ],
            { returnDocument: "after" },
        );
    }

    setStartModule(
        _id: string,
        startModule: string | undefined,
        now: Date,
    ): Promise<BotEntity | null> {
        if (startModule === undefined) {
            return this.update({ _id }, { $unset: { startModule: "" } }, now);
        }

        return this.update(
            { _id, modules: startModule },
            { $set: { startModule } },
            now,
        );
    }

    setMenuButtonModule(
        _id: string,
        menuButtonModule: string | undefined,
        now: Date,
    ): Promise<BotEntity | null> {
        if (menuButtonModule === undefined) {
            return this.update(
                { _id },
                {
                    $set: { isMenuButtonManaged: true },
                    $unset: { menuButtonModule: "" },
                },
                now,
            );
        }

        return this.update(
            { _id, modules: menuButtonModule },
            { $set: { menuButtonModule, isMenuButtonManaged: true } },
            now,
        );
    }

    replaceToken(
        _id: string,
        telegramId: string,
        token: EncryptedBotToken,
        username: string,
        now: Date,
    ): Promise<BotEntity | null> {
        return this.update(
            { _id, telegramId },
            { $set: { token, username } },
            now,
        );
    }

    async moveToTelegramBot(
        _id: string,
        telegramId: string,
        token: EncryptedBotToken,
        username: string,
        now: Date,
    ): Promise<BotEntity | null> {
        try {
            return await this.update(
                { _id },
                { $set: { telegramId, token, username } },
                now,
            );
        } catch (err) {
            if (isDuplicateKeyError(err)) {
                throw new BotTelegramIdTakenError(telegramId);
            }

            throw err;
        }
    }

    disable(_id: string, now: Date): Promise<BotEntity | null> {
        return this.update(
            { _id, disabledAt: { $exists: false } },
            { $set: { disabledAt: now } },
            now,
        );
    }

    enable(_id: string, now: Date): Promise<BotEntity | null> {
        return this.update(
            { _id, disabledAt: { $exists: true } },
            { $unset: { disabledAt: "" } },
            now,
        );
    }

    private update(
        filter: Filter<BotEntity>,
        change: {
            $set?: Partial<BotEntity>;
            $unset?: Partial<
                Record<"disabledAt" | "menuButtonModule" | "startModule", "">
            >;
        },
        now: Date,
    ): Promise<BotEntity | null> {
        return this.bots.findOneAndUpdate(
            filter,
            withUpdateStamp(change, now),
            { returnDocument: "after" },
        );
    }

    private async createRoot(
        telegramId: string,
        now: Date,
    ): Promise<BotEntity> {
        const bot = await this.bots.findOneAndUpdate(
            { _id: newRootBotId },
            {
                $setOnInsert: {
                    telegramId,
                    isRoot: true,
                    modules: [],
                    ...createdStamp(now),
                },
            },
            { upsert: true, returnDocument: "after" },
        );

        if (!bot) {
            throw new Error("The root bot was not stored");
        }

        return bot;
    }
}

function keepUnlessTurnedOff(field: string, module: string) {
    return {
        $cond: [
            { $and: [{ $in: [module, "$modules"] }, { $eq: [field, module] }] },
            "$$REMOVE",
            field,
        ],
    };
}

export default fp(
    async function (fastify: FastifyInstance) {
        fastify.decorate(
            "botsRepository",
            new BotsRepository(
                readMongoDb(fastify).collection<BotEntity>("bots"),
            ),
        );
    },
    {
        name: "bots-repository",
        dependencies: ["@fastify/mongodb"],
    },
);
