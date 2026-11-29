import { LedgerOwner } from "./ledger-account-entity.js";
import { LedgerEntryEntity } from "./ledger-entry-entity.js";

export interface LedgerUnitDefinition<TKind extends string> {
    kinds: readonly TKind[];
    income?: readonly NoInfer<TKind>[];
    allowNegative?: boolean;
    scoped?: boolean;
}

export interface LedgerAccount<TKind extends string = string> {
    unit: LedgerUnit<TKind>;
    botId: string;
    owner: LedgerOwner;
    scope?: string;
}

export interface LedgerLegInput<TKind extends string> {
    owner: LedgerOwner;
    scope?: string;
    amount: number;
    kind: TKind;
}

export interface LedgerLeg {
    unit: string;
    owner: LedgerOwner;
    scope?: string;
    amount: number;
    kind: string;
}

const unitNamePattern = /^[a-z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/;
const kindNamePattern = /^[a-z][A-Za-z0-9]*$/;

export class LedgerUnit<TKind extends string = string> {
    readonly name: string;
    readonly allowNegative: boolean;
    readonly scoped: boolean;
    private readonly kinds: Set<string>;
    private readonly incomeKinds: Set<string>;

    constructor(name: string, definition: LedgerUnitDefinition<TKind>) {
        if (!unitNamePattern.test(name)) {
            throw new Error(
                `Ledger unit "${name}" must be named <domain>.<name>`,
            );
        }

        this.name = name;
        this.allowNegative = definition.allowNegative ?? false;
        this.scoped = definition.scoped ?? false;
        this.kinds = new Set(definition.kinds);
        this.incomeKinds = new Set(definition.income);

        for (const kind of this.kinds) {
            if (!kindNamePattern.test(kind)) {
                throw new Error(
                    `Kind "${kind}" of ledger unit "${name}" must be a camel case name`,
                );
            }
        }
    }

    account(
        botId: string,
        owner: LedgerOwner,
        scope?: string,
    ): LedgerAccount<TKind> {
        return {
            unit: this,
            botId,
            owner,
            ...(scope === undefined ? {} : { scope }),
        };
    }

    leg({ owner, scope, amount, kind }: LedgerLegInput<TKind>): LedgerLeg {
        return {
            unit: this.name,
            owner,
            ...(scope === undefined ? {} : { scope }),
            amount,
            kind,
        };
    }

    owns(entry: LedgerEntryEntity): entry is LedgerEntryEntity<TKind> {
        return entry.unit === this.name;
    }

    declares(kind: string): boolean {
        return this.kinds.has(kind);
    }

    isIncome(kind: string): boolean {
        return this.incomeKinds.has(kind);
    }
}
