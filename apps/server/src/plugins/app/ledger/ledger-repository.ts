import { FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { Collection, Document, Filter, ObjectId } from "mongodb";
import { createdStamp, updateStampStage } from "../../../entity.js";
import { readMongoDb } from "../../external/mongo.js";
import { Page, PageRequest } from "../page.js";
import { Transaction } from "../transactions-service.js";
import {
    LedgerAccountEntity,
    LedgerAccountKey,
} from "./ledger-account-entity.js";
import { LedgerEntryEntity, LedgerReference } from "./ledger-entry-entity.js";

export interface LedgerMovementData {
    account: LedgerAccountKey;
    kind: string;
    amount: number;
    isIncome: boolean;
}

export type LedgerPostedForm =
    | {
          type: "posting" | "forgiveness";
          reference: LedgerReference;
          leg: number;
      }
    | {
          type: "reversal";
          reference: LedgerReference;
          leg: number;
          reversesEntryId: ObjectId;
      };

export interface LedgerPostedMovement extends LedgerMovementData {
    effectiveAt: Date;
    form: LedgerPostedForm;
}

export interface LedgerAccumulatedMovement extends LedgerMovementData {
    period: Date;
}

export interface LedgerApplied {
    account: LedgerAccountEntity;
    entry: LedgerEntryEntity;
}

export interface LedgerPeriod {
    from?: Date;
    to?: Date;
}

export interface LedgerHistoryRequest extends PageRequest, LedgerPeriod {
    order?: "newestFirst" | "oldestFirst";
}

export interface LedgerStatementLine {
    entry: LedgerEntryEntity;
    runningAmount: number;
}

export interface LedgerSumQuery extends LedgerPeriod {
    botId: string;
    unit: string;
    kinds?: string[];
}

export class LedgerRepository {
    private readonly accounts: Collection<LedgerAccountEntity>;
    private readonly entries: Collection<LedgerEntryEntity>;

    constructor(
        accounts: Collection<LedgerAccountEntity>,
        entries: Collection<LedgerEntryEntity>,
    ) {
        this.accounts = accounts;
        this.entries = entries;
    }

    async post(
        movement: LedgerPostedMovement,
        now: Date,
        tx: Transaction,
    ): Promise<LedgerApplied> {
        const account = await this.moveBalance(movement, now, tx);
        const entry: LedgerEntryEntity = {
            _id: new ObjectId(),
            ...entryFieldsOf(movement, account),
            effectiveAt: movement.effectiveAt,
            ...movement.form,
            ...createdStamp(now),
        };

        await this.entries.insertOne(entry, { session: tx.session });

        return { account, entry };
    }

    async accumulate(
        movement: LedgerAccumulatedMovement,
        now: Date,
        tx: Transaction,
    ): Promise<LedgerApplied> {
        const account = await this.moveBalance(movement, now, tx);
        const { amount, ...fields } = entryFieldsOf(movement, account);
        const entry = await this.entries.findOneAndUpdate(
            {
                accountId: account._id,
                kind: movement.kind,
                period: movement.period,
            },
            [
                {
                    $set: {
                        ...literalsOf(fields),
                        type: "accumulation",
                        effectiveAt: movement.period,
                        amount: { $add: [{ $ifNull: ["$amount", 0] }, amount] },
                    },
                },
                updateStampStage(now),
            ],
            { upsert: true, returnDocument: "after", session: tx.session },
        );

        if (!entry) {
            throw new Error("The accumulation entry was not stored");
        }

        return { account, entry };
    }

    findAccount(
        { botId, owner, unit, scope }: LedgerAccountKey,
        tx?: Transaction,
    ): Promise<LedgerAccountEntity | null> {
        return this.accounts.findOne(
            accountFilter({ botId, owner, unit, scope }),
            { session: tx?.session },
        );
    }

    findAccounts(
        keys: LedgerAccountKey[],
        tx?: Transaction,
    ): Promise<LedgerAccountEntity[]> {
        return this.accounts
            .find({ $or: keys.map(accountFilter) }, { session: tx?.session })
            .toArray();
    }

    findAccountsByIds(
        ids: ObjectId[],
        tx?: Transaction,
    ): Promise<LedgerAccountEntity[]> {
        return this.accounts
            .find({ _id: { $in: ids } }, { session: tx?.session })
            .toArray();
    }

    findPosting(
        botId: string,
        reference: LedgerReference,
        tx?: Transaction,
    ): Promise<LedgerEntryEntity[]> {
        return this.entries
            .find(
                {
                    botId,
                    "reference.type": reference.type,
                    "reference.id": reference.id,
                },
                { session: tx?.session },
            )
            .sort({ leg: 1, sequence: 1 })
            .toArray();
    }

    async findHistoryPage(
        accountId: ObjectId,
        { skip, limit, order, from, to }: LedgerHistoryRequest,
    ): Promise<Page<LedgerEntryEntity>> {
        const filter: Filter<LedgerEntryEntity> = {
            accountId,
            ...rangeOf("updatedAt", { from, to }),
        };
        const [items, total] = await Promise.all([
            this.entries
                .find(filter)
                .sort({ sequence: order === "oldestFirst" ? 1 : -1 })
                .skip(skip)
                .limit(limit)
                .toArray(),
            this.entries.countDocuments(filter),
        ]);

        return { items, total };
    }

    async findStatementPage(
        accountId: ObjectId,
        period: LedgerPeriod,
        { skip, limit }: PageRequest,
    ): Promise<Page<LedgerStatementLine>> {
        const filter: Filter<LedgerEntryEntity> = {
            accountId,
            ...rangeOf("effectiveAt", period),
        };
        const [lines, total] = await Promise.all([
            this.entries
                .aggregate<LedgerEntryEntity & { runningAmount: number }>([
                    { $match: filter },
                    {
                        $setWindowFields: {
                            sortBy: { effectiveAt: 1, _id: 1 },
                            output: {
                                runningAmount: {
                                    $sum: "$amount",
                                    window: {
                                        documents: ["unbounded", "current"],
                                    },
                                },
                            },
                        },
                    },
                    { $skip: skip },
                    { $limit: limit },
                ])
                .toArray(),
            this.entries.countDocuments(filter),
        ]);

        return {
            items: lines.map(({ runningAmount, ...entry }) => ({
                entry,
                runningAmount,
            })),
            total,
        };
    }

    sumOfAccount(accountId: ObjectId, period: LedgerPeriod): Promise<number> {
        return this.sumAmount({
            accountId,
            ...rangeOf("effectiveAt", period),
        });
    }

    sum({ botId, unit, kinds, ...period }: LedgerSumQuery): Promise<number> {
        return this.sumAmount({
            botId,
            unit,
            ...rangeOf("effectiveAt", period),
            ...(kinds ? { kind: { $in: kinds } } : {}),
        });
    }

    private async moveBalance(
        { account, amount, isIncome }: LedgerMovementData,
        now: Date,
        tx: Transaction,
    ): Promise<LedgerAccountEntity> {
        const moved = await this.accounts.findOneAndUpdate(
            accountFilter(account),
            [
                {
                    $set: {
                        balance: {
                            $add: [{ $ifNull: ["$balance", 0] }, amount],
                        },
                        totalIncome: {
                            $add: [
                                { $ifNull: ["$totalIncome", 0] },
                                isIncome ? amount : 0,
                            ],
                        },
                    },
                },
                updateStampStage(now),
            ],
            { upsert: true, returnDocument: "after", session: tx.session },
        );

        if (!moved) {
            throw new Error("The ledger account was not stored");
        }

        return moved;
    }

    private async sumAmount(
        filter: Filter<LedgerEntryEntity>,
    ): Promise<number> {
        const [result] = await this.entries
            .aggregate<{ total: number }>([
                { $match: filter },
                { $group: { _id: null, total: { $sum: "$amount" } } },
            ])
            .toArray();

        return result?.total ?? 0;
    }
}

function accountFilter({
    botId,
    owner,
    unit,
    scope,
}: LedgerAccountKey): Filter<LedgerAccountEntity> {
    return {
        botId,
        "owner.type": owner.type,
        "owner.id": owner.id,
        unit,
        scope,
    };
}

function entryFieldsOf(
    { account: { botId, unit }, kind, amount, isIncome }: LedgerMovementData,
    account: LedgerAccountEntity,
) {
    return {
        botId,
        accountId: account._id,
        unit,
        kind,
        amount,
        isIncome,
        sequence: account.version,
        balanceAfter: account.balance,
    };
}

function literalsOf(fields: Record<string, unknown>): Document {
    return Object.fromEntries(
        Object.entries(fields).map(([name, value]) => [
            name,
            { $literal: value },
        ]),
    );
}

function rangeOf(
    field: "effectiveAt" | "updatedAt",
    { from, to }: LedgerPeriod,
): Filter<LedgerEntryEntity> {
    if (!from && !to) {
        return {};
    }

    return {
        [field]: {
            ...(from ? { $gte: from } : {}),
            ...(to ? { $lt: to } : {}),
        },
    };
}

export default fp(
    async function (fastify: FastifyInstance) {
        const db = readMongoDb(fastify);

        fastify.decorate(
            "ledgerRepository",
            new LedgerRepository(
                db.collection<LedgerAccountEntity>("ledgerAccounts"),
                db.collection<LedgerEntryEntity>("ledgerEntries"),
            ),
        );
    },
    {
        name: "ledger-repository",
        dependencies: ["@fastify/mongodb"],
    },
);
