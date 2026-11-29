import { LedgerAccountKey } from "./ledger-account-entity.js";

export class LedgerInsufficientFundsError extends Error {
    readonly account: LedgerAccountKey;
    readonly amount: number;
    readonly balance: number;

    constructor(account: LedgerAccountKey, amount: number, balance: number) {
        super(
            `Account of ${account.owner.type} ${account.owner.id} in "${account.unit}" holds ${balance} and can't cover ${amount}`,
        );
        this.name = "LedgerInsufficientFundsError";
        this.account = account;
        this.amount = amount;
        this.balance = balance;
    }
}
