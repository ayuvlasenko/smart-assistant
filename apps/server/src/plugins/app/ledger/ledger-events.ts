import { Transaction } from "../transactions-service.js";
import { LedgerEntryEntity } from "./ledger-entry-entity.js";
import { LedgerAccount } from "./ledger-unit.js";

export interface LedgerEvents {
    "ledger.moved": {
        account: LedgerAccount;
        entry: LedgerEntryEntity;
        balance: number;
        totalIncome: number;
        tx: Transaction;
    };
}
