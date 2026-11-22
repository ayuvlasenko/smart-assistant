import { BaseEntity } from "../../../entity.js";

export interface LedgerOwner {
    type: string;
    id: string;
}

export interface LedgerAccountKey {
    botId: string;
    owner: LedgerOwner;
    unit: string;
    scope: string | null;
}

export interface LedgerAccountEntity extends BaseEntity, LedgerAccountKey {
    balance: number;
    totalIncome: number;
}
