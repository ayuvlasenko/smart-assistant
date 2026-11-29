import { LedgerOwner } from "./ledger-account-entity.js";
import { LedgerEntryEntity } from "./ledger-entry-entity.js";

export interface LedgerKindDefinition {
    income?: boolean;
}

export interface LedgerUnitDefinition<
    TKinds extends Record<string, LedgerKindDefinition>,
> {
    kinds: TKinds;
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
    private readonly kinds: Map<string, LedgerKindDefinition>;

    constructor(
        name: string,
        definition: LedgerUnitDefinition<Record<TKind, LedgerKindDefinition>>,
    ) {
        if (!unitNamePattern.test(name)) {
            throw new Error(
                `Ledger unit "${name}" must be named <domain>.<name>`,
            );
        }

        this.name = name;
        this.allowNegative = definition.allowNegative ?? false;
        this.scoped = definition.scoped ?? false;
        this.kinds = new Map(Object.entries(definition.kinds));

        for (const kind of this.kinds.keys()) {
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

    findKind(kind: string): LedgerKindDefinition | undefined {
        return this.kinds.get(kind);
    }
}
