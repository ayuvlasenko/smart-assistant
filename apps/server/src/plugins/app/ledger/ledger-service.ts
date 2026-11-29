import Emittery from "emittery";
import { FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { Page, PageRequest } from "../page.js";
import { Transaction, TransactionsService } from "../transactions-service.js";
import {
    LedgerAccountEntity,
    LedgerAccountKey,
} from "./ledger-account-entity.js";
import {
    LedgerEntryEntity,
    LedgerPostingEntry,
    LedgerReference,
} from "./ledger-entry-entity.js";
import { LedgerInsufficientFundsError } from "./ledger-errors.js";
import { LedgerEvents } from "./ledger-events.js";
import {
    LedgerApplied,
    LedgerHistoryRequest,
    LedgerMovementData,
    LedgerPeriod,
    LedgerPostedMovement,
    LedgerRepository,
} from "./ledger-repository.js";
import {
    LedgerAccount,
    LedgerKindDefinition,
    LedgerLeg,
    LedgerUnit,
    LedgerUnitDefinition,
} from "./ledger-unit.js";

export interface LedgerPosting {
    botId: string;
    reference: LedgerReference;
    legs: LedgerLeg[];
    now: Date;
    effectiveAt?: Date;
}

export interface LedgerReversal {
    botId: string;
    reference: LedgerReference;
    now: Date;
    forgive?: boolean;
}

export interface LedgerAccumulation {
    botId: string;
    period: Date;
    legs: LedgerLeg[];
    now: Date;
}

export interface LedgerPostingResult {
    entries: LedgerEntryEntity[];
    isReplay: boolean;
}

export interface LedgerBalance {
    balance: number;
    totalIncome: number;
}

export interface LedgerStatementLine<TKind extends string = string> {
    entry: LedgerEntryEntity<TKind>;
    balance: number;
}

export interface LedgerStatement<TKind extends string = string> extends Page<
    LedgerStatementLine<TKind>
> {
    opening: number;
    closing: number;
}

export interface LedgerSum<TKind extends string = string> extends LedgerPeriod {
    botId: string;
    unit: LedgerUnit<TKind>;
    kinds?: TKind[];
}

export type LedgerTransaction =
    "ledger.record" | "ledger.reverse" | "ledger.accumulate";

export class LedgerService {
    private readonly units = new Map<string, LedgerUnit>();
    private readonly ledgerRepository: LedgerRepository;
    private readonly transactions: TransactionsService<LedgerTransaction>;
    private readonly eventEmitter: Emittery<LedgerEvents>;

    constructor(
        ledgerRepository: LedgerRepository,
        transactions: TransactionsService<LedgerTransaction>,
        eventEmitter: Emittery<LedgerEvents>,
    ) {
        this.ledgerRepository = ledgerRepository;
        this.transactions = transactions;
        this.eventEmitter = eventEmitter;
    }

    unit<const TKinds extends Record<string, LedgerKindDefinition>>(
        name: string,
        definition: LedgerUnitDefinition<TKinds>,
    ): LedgerUnit<keyof TKinds & string> {
        if (this.units.has(name)) {
            throw new Error(`Ledger unit "${name}" is already declared`);
        }

        const unit = new LedgerUnit<keyof TKinds & string>(name, definition);

        this.units.set(name, unit);

        return unit;
    }

    async record(
        posting: LedgerPosting,
        tx?: Transaction,
    ): Promise<LedgerPostingResult> {
        if (!tx) {
            return this.transactions.run("ledger.record", (own) =>
                this.record(posting, own),
            );
        }

        const { botId, reference, now } = posting;
        const movements = this.planLegs(botId, posting.legs).map(
            (movement, leg): LedgerPostedMovement => ({
                ...movement,
                effectiveAt: posting.effectiveAt ?? now,
                form: { type: "posting", reference, leg },
            }),
        );
        const posted = (
            await this.ledgerRepository.findPosting(botId, reference, tx)
        ).filter(({ type }) => type === "posting");

        if (posted.length) {
            await this.assertSameLegs(reference, movements, posted, tx);

            return { entries: posted, isReplay: true };
        }

        await this.assertCovered(movements, tx);

        const applied: LedgerApplied[] = [];

        for (const movement of movements) {
            applied.push(await this.post(movement, now, tx));
        }

        await this.notify(applied, tx);

        return { entries: applied.map(({ entry }) => entry), isReplay: false };
    }

    async reverse(
        reversal: LedgerReversal,
        tx?: Transaction,
    ): Promise<LedgerPostingResult> {
        if (!tx) {
            return this.transactions.run("ledger.reverse", (own) =>
                this.reverse(reversal, own),
            );
        }

        const { botId, reference, now } = reversal;
        const entries = await this.ledgerRepository.findPosting(
            botId,
            reference,
            tx,
        );
        const posted = entries.filter(
            (entry): entry is LedgerPostingEntry => entry.type === "posting",
        );
        const reversed = entries.filter(({ type }) => type !== "posting");

        if (!posted.length) {
            throw new Error(`${describeReference(reference)} is not posted`);
        }

        if (reversed.length) {
            return { entries: reversed, isReplay: true };
        }

        const accounts = await this.ledgerRepository.findAccountsByIds(
            posted.map(({ accountId }) => accountId),
            tx,
        );
        const stornos = posted.map((original): LedgerPostedMovement => {
            const account = accounts.find(({ _id }) =>
                _id.equals(original.accountId),
            );

            if (!account) {
                throw new Error(
                    `${describeReference(reference)} has an entry without its account`,
                );
            }

            return {
                account: keyOf(account),
                kind: original.kind,
                amount: -original.amount,
                isIncome: original.isIncome,
                effectiveAt: original.effectiveAt,
                form: {
                    type: "reversal",
                    reference,
                    leg: original.leg,
                    reversesEntryId: original._id,
                },
            };
        });

        if (!reversal.forgive) {
            await this.assertCovered(stornos, tx);
        }

        const applied: LedgerApplied[] = [];

        for (const storno of stornos) {
            applied.push(await this.post(storno, now, tx));
        }

        for (const debt of this.listDebts(stornos, applied)) {
            applied.push(await this.post(debt, now, tx));
        }

        await this.notify(applied, tx);

        return { entries: applied.map(({ entry }) => entry), isReplay: false };
    }

    async accumulate(
        accumulation: LedgerAccumulation,
        tx?: Transaction,
    ): Promise<LedgerEntryEntity[]> {
        if (!tx) {
            return this.transactions.run("ledger.accumulate", (own) =>
                this.accumulate(accumulation, own),
            );
        }

        const { botId, period, now } = accumulation;
        const movements = this.planLegs(botId, accumulation.legs);

        await this.assertCovered(movements, tx);

        const applied: LedgerApplied[] = [];

        for (const movement of movements) {
            applied.push(
                readWholeNumbers(
                    await this.ledgerRepository.accumulate(
                        { ...movement, period },
                        now,
                        tx,
                    ),
                ),
            );
        }

        await this.notify(applied, tx);

        return applied.map(({ entry }) => entry);
    }

    async balance(
        account: LedgerAccount,
        tx?: Transaction,
    ): Promise<LedgerBalance> {
        const stored = await this.ledgerRepository.findAccount(
            this.readKey(account),
            tx,
        );

        return {
            balance: stored?.balance ?? 0,
            totalIncome: stored?.totalIncome ?? 0,
        };
    }

    async balanceAt(account: LedgerAccount, at: Date): Promise<number> {
        const stored = await this.ledgerRepository.findAccount(
            this.readKey(account),
        );

        return stored
            ? this.ledgerRepository.sumOfAccount(stored._id, { to: at })
            : 0;
    }

    async history<TKind extends string>(
        account: LedgerAccount<TKind>,
        request: LedgerHistoryRequest,
    ): Promise<Page<LedgerEntryEntity<TKind>>> {
        const stored = await this.ledgerRepository.findAccount(
            this.readKey(account),
        );

        if (!stored) {
            return { items: [], total: 0 };
        }

        const { items, total } = await this.ledgerRepository.findHistoryPage(
            stored._id,
            request,
        );

        return { items: this.readEntries(account.unit, items), total };
    }

    async statement<TKind extends string>(
        account: LedgerAccount<TKind>,
        period: LedgerPeriod,
        page: PageRequest,
    ): Promise<LedgerStatement<TKind>> {
        const stored = await this.ledgerRepository.findAccount(
            this.readKey(account),
        );

        if (!stored) {
            return { items: [], total: 0, opening: 0, closing: 0 };
        }

        const [opening, closing, { items, total }] = await Promise.all([
            period.from
                ? this.ledgerRepository.sumOfAccount(stored._id, {
                      to: period.from,
                  })
                : 0,
            this.ledgerRepository.sumOfAccount(stored._id, { to: period.to }),
            this.ledgerRepository.findStatementPage(stored._id, period, page),
        ]);
        const entries = this.readEntries(
            account.unit,
            items.map(({ entry }) => entry),
        );

        return {
            items: entries.map((entry, index) => ({
                entry,
                balance: opening + (items[index]?.runningAmount ?? 0),
            })),
            total,
            opening,
            closing,
        };
    }

    async findPosting(
        botId: string,
        reference: LedgerReference,
        tx?: Transaction,
    ): Promise<LedgerEntryEntity[]> {
        const entries = await this.ledgerRepository.findPosting(
            botId,
            reference,
            tx,
        );

        for (const entry of entries) {
            this.readEntries(this.readUnit(entry.unit), [entry]);
        }

        return entries;
    }

    sum<TKind extends string>({
        unit,
        ...query
    }: LedgerSum<TKind>): Promise<number> {
        this.assertDeclared(unit);

        return this.ledgerRepository.sum({ ...query, unit: unit.name });
    }

    private planLegs(botId: string, legs: LedgerLeg[]): LedgerMovementData[] {
        if (!legs.length) {
            throw new Error("A ledger movement needs at least one leg");
        }

        const movements = legs.map((leg) => this.planLeg(botId, leg));
        const targets = new Set(
            movements.map(({ account, kind }) =>
                JSON.stringify([identityOf(account), kind]),
            ),
        );

        if (targets.size < movements.length) {
            throw new Error(
                "Two legs of a ledger movement have one account and one kind",
            );
        }

        return movements;
    }

    private planLeg(botId: string, leg: LedgerLeg): LedgerMovementData {
        const unit = this.readUnit(leg.unit);
        const kind = unit.findKind(leg.kind);

        if (!kind) {
            throw new Error(
                `Ledger unit "${unit.name}" does not declare the kind "${leg.kind}"`,
            );
        }

        if (!Number.isSafeInteger(leg.amount) || leg.amount === 0) {
            throw new Error(
                `Amount ${leg.amount} of a ledger leg must be a whole number other than zero`,
            );
        }

        if (kind.income && leg.amount < 0) {
            throw new Error(
                `Income kind "${leg.kind}" of ledger unit "${unit.name}" takes a positive amount`,
            );
        }

        return {
            account: this.readKey(unit.account(botId, leg.owner, leg.scope)),
            kind: leg.kind,
            amount: leg.amount,
            isIncome: kind.income ?? false,
        };
    }

    private async post(
        movement: LedgerPostedMovement,
        now: Date,
        tx: Transaction,
    ): Promise<LedgerApplied> {
        return readWholeNumbers(
            await this.ledgerRepository.post(movement, now, tx),
        );
    }

    private async assertCovered(
        movements: LedgerMovementData[],
        tx: Transaction,
    ): Promise<void> {
        const debits = this.sumByAccount(movements).filter(
            ({ amount }) => amount < 0,
        );

        if (!debits.length) {
            return;
        }

        const stored = await this.ledgerRepository.findAccounts(
            debits.map(({ account }) => account),
            tx,
        );

        for (const { account, amount } of debits) {
            const balance =
                stored.find(
                    (candidate) =>
                        identityOf(candidate) === identityOf(account),
                )?.balance ?? 0;

            if (balance + amount < 0) {
                throw new LedgerInsufficientFundsError(
                    account,
                    amount,
                    balance,
                );
            }
        }
    }

    private sumByAccount(
        movements: LedgerMovementData[],
    ): Pick<LedgerMovementData, "account" | "amount">[] {
        const sums = new Map<
            string,
            Pick<LedgerMovementData, "account" | "amount">
        >();

        for (const { account, amount } of movements) {
            if (this.readUnit(account.unit).allowNegative) {
                continue;
            }

            const identity = identityOf(account);

            sums.set(identity, {
                account,
                amount: (sums.get(identity)?.amount ?? 0) + amount,
            });
        }

        return [...sums.values()];
    }

    private listDebts(
        stornos: LedgerPostedMovement[],
        applied: LedgerApplied[],
    ): LedgerPostedMovement[] {
        const last = new Map<string, number>();

        for (const [index, { account }] of stornos.entries()) {
            last.set(identityOf(account), index);
        }

        return [...last.values()].flatMap((index) => {
            const storno = stornos[index];
            const balance = applied[index]?.account.balance ?? 0;

            if (
                !storno ||
                balance >= 0 ||
                this.readUnit(storno.account.unit).allowNegative
            ) {
                return [];
            }

            return [
                {
                    ...storno,
                    amount: -balance,
                    isIncome: false,
                    form: {
                        type: "forgiveness",
                        reference: storno.form.reference,
                        leg: storno.form.leg,
                    },
                },
            ];
        });
    }

    private async notify(
        applied: LedgerApplied[],
        tx: Transaction,
    ): Promise<void> {
        for (const { account, entry } of applied) {
            try {
                await this.eventEmitter.emitSerial("ledger.moved", {
                    account: this.readUnit(entry.unit).account(
                        account.botId,
                        account.owner,
                        account.scope ?? undefined,
                    ),
                    entry,
                    balance: account.balance,
                    totalIncome: account.totalIncome,
                    tx,
                });
            } catch (err) {
                if (err instanceof LedgerInsufficientFundsError) {
                    throw new Error(
                        'A listener of "ledger.moved" let the refusal of its own posting escape',
                        { cause: err },
                    );
                }

                throw err;
            }
        }
    }

    private async assertSameLegs(
        reference: LedgerReference,
        movements: LedgerPostedMovement[],
        posted: LedgerEntryEntity[],
        tx: Transaction,
    ): Promise<void> {
        const accounts = await this.ledgerRepository.findAccountsByIds(
            posted.map(({ accountId }) => accountId),
            tx,
        );
        const describe = (
            { owner, unit, scope }: LedgerAccountKey,
            kind: string,
            amount: number,
        ) => JSON.stringify([owner.type, owner.id, unit, scope, kind, amount]);
        const requested = movements.map(({ account, kind, amount }) =>
            describe(account, kind, amount),
        );
        const stored = posted.map(({ accountId, kind, amount }) => {
            const account = accounts.find(({ _id }) => _id.equals(accountId));

            return account ? describe(account, kind, amount) : "";
        });

        if (
            requested.length !== stored.length ||
            requested.some((leg, index) => leg !== stored[index])
        ) {
            throw new Error(
                `${describeReference(reference)} is already posted with other legs`,
            );
        }
    }

    private readKey({
        unit,
        botId,
        owner,
        scope,
    }: LedgerAccount): LedgerAccountKey {
        this.assertDeclared(unit);

        if (unit.scoped !== (scope !== undefined)) {
            throw new Error(
                unit.scoped
                    ? `An account of ledger unit "${unit.name}" needs a scope`
                    : `An account of ledger unit "${unit.name}" takes no scope`,
            );
        }

        return { botId, owner, unit: unit.name, scope: scope ?? null };
    }

    private readUnit(name: string): LedgerUnit {
        const unit = this.units.get(name);

        if (!unit) {
            throw new Error(`Ledger unit "${name}" is not declared`);
        }

        return unit;
    }

    private assertDeclared(unit: LedgerUnit): void {
        if (this.units.get(unit.name) !== unit) {
            throw new Error(`Ledger unit "${unit.name}" is not declared`);
        }
    }

    private readEntries<TKind extends string>(
        unit: LedgerUnit<TKind>,
        entries: LedgerEntryEntity[],
    ): LedgerEntryEntity<TKind>[] {
        return entries.map((entry) => {
            if (!unit.owns(entry) || !unit.findKind(entry.kind)) {
                throw new Error(
                    `Ledger entry ${entry._id.toHexString()} has the kind "${entry.kind}" that unit "${unit.name}" does not declare`,
                );
            }

            return entry;
        });
    }
}

function readWholeNumbers(applied: LedgerApplied): LedgerApplied {
    const { account, entry } = applied;

    if (
        ![account.balance, account.totalIncome, entry.amount].every((value) =>
            Number.isSafeInteger(value),
        )
    ) {
        throw new Error(
            `A number of ledger account ${account._id.toHexString()} left the range of whole numbers`,
        );
    }

    return applied;
}

function identityOf({ botId, owner, unit, scope }: LedgerAccountKey): string {
    return JSON.stringify([botId, owner.type, owner.id, unit, scope]);
}

function keyOf({
    botId,
    owner,
    unit,
    scope,
}: LedgerAccountEntity): LedgerAccountKey {
    return { botId, owner, unit, scope };
}

function describeReference({ type, id }: LedgerReference): string {
    return `Ledger reference ${type}:${id}`;
}

export default fp(
    async function (fastify: FastifyInstance) {
        fastify.decorate(
            "ledgerService",
            new LedgerService(
                fastify.getDecorator<LedgerRepository>("ledgerRepository"),
                fastify.getDecorator<TransactionsService<LedgerTransaction>>(
                    "transactions",
                ),
                fastify.getDecorator<Emittery<LedgerEvents>>("eventEmitter"),
            ),
        );
    },
    {
        name: "ledger-service",
        dependencies: ["emittery", "ledger-repository", "transactions"],
    },
);
