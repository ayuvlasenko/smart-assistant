# Generic ledger module

A plan for a domain that keeps balances and a journal of their movements for any other domain. The ledger holds no list of units, kinds, owner types or reference types: a consumer brings them. Delete this file when the work is merged.

## Scope

In the branch, in this order:

1. Bring the five repositories to one form.
2. Add a transaction runner that every domain shares.
3. Add the `ledger` domain.
4. Add a backlog item for the reconciliation that is left out.

Left out on purpose: reconciliation of a balance with its journal, a scheduler, bot screens, any consumer of the ledger.

## Decisions

### Model

- **Amount.** A whole number in the smallest unit, checked with `Number.isSafeInteger`. A balance that leaves the safe range after a movement fails the movement.
- **Signed entries, no double entry.** A leg is an account, a signed amount and a kind. Nothing forces the legs of a posting to sum to zero.
- **Unit.** Declared in code by the consumer on start, `ledger.unit("<domain>.<name>", { kinds, income, allowNegative, scoped })`. The call returns a typed `LedgerUnit`. `kinds` lists the kinds, and `income` names those of them that count as income.
- **Account.** `botId`, `owner: { type, id }` (two strings the ledger never parses), `unit`, an optional `scope`. It stores `balance`, `totalIncome` and `version`, the number of its last movement. The first credit creates it; a missing account reads as zero.
- **Reference.** `{ type, id }` names one event. One reference gets one posting and at most one reversal. A consumer that settles the same thing again uses a new reference, such as `task-reward:<taskId>:<revision>`.
- **Two times.** `effectiveAt` is the moment a movement counts for; a reversal and a forgiveness take it from the original. `createdAt` and `updatedAt` of `BaseEntity` are the moment of the write; there is no separate `recordedAt`.

### Journal entry

One collection, four forms, told apart by `type`:

| `type`         | Own fields                            | Changes after the insert |
| -------------- | ------------------------------------- | ------------------------ |
| `posting`      | `reference`, `leg`                    | Never                    |
| `reversal`     | `reference`, `leg`, `reversesEntryId` | Never                    |
| `forgiveness`  | `reference`, `leg`                    | Never                    |
| `accumulation` | `period`                              | On every movement        |

Common fields: `botId`, `accountId`, `unit`, `kind`, `amount`, `isIncome`, `effectiveAt`, `sequence`, `balanceAfter` and the fields of `BaseEntity`. `unit` and `isIncome` are copies, so that sums and a later reconciliation read the journal alone.

An accumulation merges many small movements of one account and one kind into one document per period. The consumer computes the period. Every movement adds to `amount` and moves `sequence`, `balanceAfter` and `updatedAt` to the last movement, so the numbers of an account have gaps and still sort by the order of movements. An accumulation has no reference: the ledger does not protect it from a repeat and cannot reverse it.

### Indexes

`ledgerAccounts`:

- `botId, owner.type, owner.id, unit, scope`, unique.

`ledgerEntries`:

| Index                                                                      | Serves                                         |
| -------------------------------------------------------------------------- | ---------------------------------------------- |
| `accountId, sequence`, unique                                              | `history`, the order of movements              |
| `botId, reference.type, reference.id, type, leg`, unique, with `reference` | Idempotent posting and reversal, `findPosting` |
| `accountId, kind, period`, unique, with `period`                           | The document of a period                       |
| `accountId, effectiveAt, _id`                                              | `statement`, `balanceAt`                       |
| `botId, unit, effectiveAt`                                                 | `sum`                                          |

### API

```ts
const points = ledger.unit("shop.points", {
    kinds: ["reward", "gift", "purchase"],
    income: ["reward"],
});

await ledger.record(
    {
        botId,
        reference: { type: "purchase", id },
        legs: [points.leg({ owner, amount: -150, kind: "purchase" })],
        now,
    },
    tx,
);
await ledger.reverse({ botId, reference, now, forgive: true }, tx);
await ledger.accumulate({ botId, period, legs, now }, tx);
```

- `record` returns the entries and `isReplay`. `effectiveAt` is optional and equals `now` by default. The same reference with the same legs is a replay; with other legs it is an error.
- `reverse` writes one `reversal` per original entry. On a unit without `allowNegative`, a reversal that would take a balance below zero fails with `LedgerInsufficientFundsError`; with `forgive: true` it writes the full reversal and a `forgiveness` entry that brings the balance back to zero. A forgiveness is never income. Reversing an unknown reference is an error.
- The ledger emits `ledger.moved` on the `eventEmitter` of the app, with `emitSerial`, inside the transaction, for every movement: posting, reversal, forgiveness, accumulation. A listener gets the account, the entry, the balance and the income after the movement, and `tx`, and keeps the movements of its unit with `unit.owns`. A failed listener rolls the movement back. A replay emits nothing.
- Only `LedgerInsufficientFundsError` is a class in `ledger-errors.ts`. A wrong call throws a plain `Error`: an undeclared unit or kind, a zero or unsafe amount, a negative amount of an income kind, two legs with one account and kind, a missing or an unexpected scope, a reference posted with other legs.

Reads:

| Method                                                      | Answer                                                                                                  |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `ledger.balance(account)`                                   | `balance` and `totalIncome`                                                                             |
| `ledger.history(account, { skip, limit, order, from, to })` | A `Page` of entries in the order of writing, newest first by default; the period filters by `updatedAt` |
| `ledger.statement(account, { from, to }, page)`             | Entries by `effectiveAt` with a balance computed on read, plus the opening and the closing balance      |
| `ledger.balanceAt(account, at)`                             | The balance by `effectiveAt`                                                                            |
| `ledger.findPosting(botId, reference)`                      | The entries of a posting and of its reversal                                                            |
| `ledger.sum({ botId, unit, from, to, kinds })`              | The sum of a unit over a period by `effectiveAt`, across all accounts                                   |

`history` takes the `PageRequest` of `page.ts` and returns its `Page`, so `loadPage` of `telegram-pagination.ts` takes it as it is. A read through an account returns entries typed with the kinds of the unit; `findPosting` returns entries of several units, and `unit.owns(entry)` narrows one. A read of an entry whose kind is not declared any more throws: a kind stays declared while the journal has its entries.

### Write path

`record` inside the transaction:

1. Check the call without the database.
2. Read the entries of the reference; return them on a replay.
3. Sum the legs per account, read the accounts that end lower and throw `LedgerInsufficientFundsError` when a balance can't cover its sum. Nothing is written before this check, so a caller that catches the error keeps its transaction.
4. Update each account with one `findOneAndUpdate` that changes `balance`, `totalIncome` and `version` and returns the document after the change, and insert its entry.
5. Emit `ledger.moved` for every entry, in the order of the legs.

Two transactions on one account: the later one gets a write conflict and the driver runs its callback again. A local probe of the simplified path (one account update and one entry insert in `withTransaction`, MongoDB 7.0.43, one node of a replica set): 30 concurrent first credits to a new account all passed in 149 callback attempts; 40 concurrent debits of 10 from 300 gave 30 passes, 10 refusals, a balance of 0 and the numbers 1 to 60. So an account must not be shared by many users when every action of theirs touches it.

### Repositories

- One repository per unit of consistency, not per collection: `LedgerRepository` owns both ledger collections, because an account never changes without an entry.
- No base class and no wrapper over `Collection`. Every repository calls the driver directly.
- A repository never reads the clock: every write method takes `now` from the service.
- Every entity extends `BaseEntity`. Pure helpers build the stamp of a new document, add the stamp to an update and to a pipeline update.
- A method that takes part in a transaction takes `tx` as its last parameter.
- Text rules in `AGENTS.md` keep the form; there is no lint rule for it.

### Transactions

`TransactionsService.run(name, callback)` in `plugins/app/transactions-service.ts` wraps `withTransaction` of the driver, which retries the callback on a write conflict and the commit on an unknown result. `tx` carries the session and `afterCommit(effect)`. Effects of the last attempt run in order after a successful commit; a failed effect is logged and does not fail `run`. The callback may run several times, so it calls nothing outside MongoDB. `name` labels a histogram of attempts and one of duration, as `LockService` labels its metrics.

The driver retries for 120 s by default. The runner passes `timeoutMS` of 10 s: below the 60 s hold of the update lock in `telegram-session-store.ts`. The number is a choice and was not measured.

## Steps

### 1. Repositories in one form

- [x] Add the helpers to `src/entity.ts`: the stamp of a new document, the stamp of an update that keeps the `$set` and the `$inc` of the change, the stamp stage of a pipeline update that also fills `createdAt` and `version` of a document that has none.
- [x] Move `isDuplicateKeyError` from `bots-repository.ts` to `plugins/external/mongo.ts`.
- [x] `SettingEntity` extends `BaseEntity`; new settings start at version 0 and get `createdAt`.
- [x] Migration: set `createdAt` of the stored settings from `updatedAt`. Say in the commit message that an old pod still creates a setting without `createdAt` until it is replaced, and that the stage above fills it on the next write.
- [x] Rewrite the writes of `users`, `invites`, `poker`, `settings` and `bots` repositories on the helpers; stamp the two updates of `ensureRoot`.
- [x] Pass `now` from the services: `users-service.ts`, `user-settings-service.ts`, `telegram-command-menus.ts`, `bots-registry.ts`, `bots-service.ts`, `settings-service.ts`, `invites-service.ts`.
- [x] Tests of the helpers in `src/entity.test.ts`; the tests of the five domains stay green.
- [x] `AGENTS.md`: the rules of a repository, following the `write-docs` skill.

### 2. Transaction runner

- [x] `plugins/app/transactions-service.ts` with `TransactionsService`, `Transaction` and the plugin `transactions`.
- [x] `transactions-service.test.ts`: a rollback on an error, a retry on a write conflict, an effect that runs once and only after the commit, a failed effect in the real log output, the timeout.
- [x] `AGENTS.md`: inside `run` every call takes `tx`; calls outside MongoDB go through `afterCommit`; MongoDB must be a replica set.

### 3. Ledger

- [x] Migration with both collections and their indexes.
- [x] `ledger-account-entity.ts`, `ledger-entry-entity.ts`, `ledger-errors.ts`.
- [x] `ledger-unit.ts`: the declaration, `leg`, `account`, `owns`; `ledger-events.ts`: the event `ledger.moved`.
- [x] `ledger-repository.ts`: apply a movement, accumulate, the reads.
- [x] `ledger-service.ts`: `unit`, `record`, `reverse`, `accumulate`, the reads, the check of a kind on read.
- [x] `ledger-service.test.ts` covers: a posting with several legs, a refusal that leaves nothing, a replay, a conflict of legs, concurrent debits, one reference sent twice at once, a reversal with and without `forgive`, an accumulation over two periods, subscribers, `history` in both orders and over a period, `statement` with a late reversal, `balanceAt`, `sum`, an undeclared kind, an account of a second bot that is not found.
- [x] `plugins/app/ledger/README.md`, following the `write-docs` skill, with neutral examples: the unit `points`, the kinds `reward`, `gift` and `purchase`.

### 4. Backlog

- [x] `docs/backlog/`: the ledger has no reconciliation of a balance with its journal; it is needed once something writes past the ledger. Follow the format of the existing items.

### Checks

After every step: `pnpm format`, `pnpm --filter server typecheck`, `pnpm lint`, and the tests of the touched files. Before the push: `pnpm test`.

## Outside this repository

The histograms of the transaction runner need panels in the `infra` repository, under `monitoring/`.
