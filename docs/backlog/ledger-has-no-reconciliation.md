---
worth: later
where: apps/server/src/plugins/app/ledger/ledger-repository.ts:80
added: 2026-11-22
---

# the ledger does not compare a balance with its journal

An account stores `balance`, `totalIncome` and `version`, and `LedgerRepository` changes them only together with an entry. Nothing checks afterwards that they still match the journal. Today only `LedgerService` writes the two collections, so no path makes them differ; a hand edit in MongoDB, a test or an admin tool that writes past the ledger would, and nobody would see it.

A reconciliation checks three equalities per account:

- `balance` equals the sum of `amount` of its entries.
- `totalIncome` equals the sum of `amount` of its entries with `isIncome`.
- `version` equals the highest `sequence` of its entries.

What it needs:

- A read of an account and its entries at one moment, such as a batch of accounts inside a transaction. A movement between the two reads would otherwise look like a difference.
- A pass over all accounts. A hand edit of an entry does not touch `updatedAt` of its account, so a pass over the changed accounts misses the case it exists for.
- Something that starts it. The server has no scheduler: a task inside the server with a Valkey lock and a metric, or a Kubernetes CronJob with a log line as its only signal.
- A report and no repair: which of the two numbers is right is a decision of a person.

The value is unsettled until something writes the ledger collections past `LedgerService`, or until the ledger holds something that costs money. Decide when the first of the two happens.
