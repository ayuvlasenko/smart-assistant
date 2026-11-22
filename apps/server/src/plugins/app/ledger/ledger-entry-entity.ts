import { ObjectId } from "mongodb";
import { BaseEntity } from "../../../entity.js";

export interface LedgerReference {
    type: string;
    id: string;
}

interface LedgerEntryBase<TKind extends string> extends BaseEntity {
    botId: string;
    accountId: ObjectId;
    unit: string;
    kind: TKind;
    amount: number;
    isIncome: boolean;
    effectiveAt: Date;
    sequence: number;
    balanceAfter: number;
}

export interface LedgerPostingEntry<
    TKind extends string = string,
> extends LedgerEntryBase<TKind> {
    type: "posting";
    reference: LedgerReference;
    leg: number;
}

export interface LedgerReversalEntry<
    TKind extends string = string,
> extends LedgerEntryBase<TKind> {
    type: "reversal";
    reference: LedgerReference;
    leg: number;
    reversesEntryId: ObjectId;
}

export interface LedgerForgivenessEntry<
    TKind extends string = string,
> extends LedgerEntryBase<TKind> {
    type: "forgiveness";
    reference: LedgerReference;
    leg: number;
}

export interface LedgerAccumulationEntry<
    TKind extends string = string,
> extends LedgerEntryBase<TKind> {
    type: "accumulation";
    period: Date;
}

export type LedgerEntryEntity<TKind extends string = string> =
    | LedgerPostingEntry<TKind>
    | LedgerReversalEntry<TKind>
    | LedgerForgivenessEntry<TKind>
    | LedgerAccumulationEntry<TKind>;
