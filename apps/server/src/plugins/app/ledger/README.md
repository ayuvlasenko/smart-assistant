# Ledger

The ledger keeps balances and a journal of their movements for any other domain. It holds no list of units, kinds, owner types or reference types: the domain that uses it brings them. It has no entry points and no access rules of its own; the domain that calls it checks the access.

## Constraints

- **MongoDB refuses two transactions on one document.** A transaction that writes a document which another open transaction wrote gets a write conflict at once and does not wait. `TransactionsService` runs its callback again. Measured on MongoDB 7.0.43, one node of a replica set, with an account update and an entry insert per transaction: 30 concurrent first credits to one new account all passed and took 149 runs of the callback; 30 credits to 30 accounts took 30.
- **A transaction needs a replica set.** A standalone server fails every movement.
- **A JavaScript number holds whole numbers exactly up to `Number.MAX_SAFE_INTEGER`,** 2^53 − 1. Past it a sum loses units without an error.

## How to use it

Declare a unit once, on start, in the service of the domain that owns it. The name is `<domain>.<name>`. A kind names the reason of a movement. The amounts of a kind listed in `income` count in `totalIncome` of the account; the amounts of every other kind move only the balance.

```ts
const points = ledgerService.unit("shop.points", {
    kinds: ["reward", "gift", "purchase"],
    income: ["reward"],
});
const owner = { type: "user", id: user._id.toHexString() };

await ledgerService.record({
    botId: user.botId,
    reference: { type: "purchase", id: purchaseId },
    legs: [points.leg({ owner, amount: -150, kind: "purchase" })],
    now,
});

const { balance } = await ledgerService.balance(
    points.account(user.botId, owner),
);
```

`points` is typed with its kinds, so `kind: "purchas"` does not compile, and neither does a kind in `income` that `kinds` does not list. An amount is a whole number in the smallest unit, positive for a credit and negative for a debit.

| Call                                          | What it does                                                                                 |
| --------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `record({ botId, reference, legs, now })`     | Applies every leg or none. See [One reference, one event](#one-reference-one-event)          |
| `reverse({ botId, reference, now, forgive })` | Takes a posting back. See [Reversal and forgiveness](#reversal-and-forgiveness)              |
| `accumulate({ botId, period, legs, now })`    | Adds small movements to one entry per period. See [Accumulation](#accumulation)              |
| `eventEmitter.on("ledger.moved", listener)`   | Runs a listener inside the transaction of every movement. See [Listeners](#listeners)        |
| `balance(account)`                            | `balance` and `totalIncome`; zeros for an account that has no movement yet                   |
| `history(account, request)`                   | The entries in the order of writing. See [Two views of an account](#two-views-of-an-account) |
| `statement(account, period, page)`            | The entries in the order they count for, with the balance after each                         |
| `balanceAt(account, at)`                      | The balance right before `at`, by the time the entries count for                             |
| `findPosting(botId, reference)`               | The entries of a posting, of its reversal and of its forgiveness                             |
| `sum({ botId, unit, from, to, kinds })`       | The sum of a unit over a period, across all accounts                                         |

Rules of use:

- **Pass `tx` when the movement belongs to a bigger action.** `record`, `reverse` and `accumulate` take the `tx` of `transactions.run` as the last argument and write inside that transaction. Without `tx` each of them opens its own.
- **Catch only `LedgerInsufficientFundsError`.** It says that a balance can't cover a debit, and the ledger throws it before it writes anything, so a caller that catches it inside its own transaction goes on with that transaction. Every other error is a wrong call and a plain `Error`: an undeclared unit or kind, a zero or fractional amount, a negative amount of an income kind, two legs with one account and one kind, a scope that the unit does not expect. Let such an error leave the callback of `transactions.run`: a caught one commits what the call wrote before it.
- **Keep a kind declared while the journal has its entries.** A read of an entry whose kind is gone throws `has the kind "…" that unit "…" does not declare`, because the type of the entry would promise a kind that the code no longer knows.
- **Do not share one account between many users when every action of theirs moves it.** Their transactions conflict on that document, see [Constraints](#constraints). Sum such a number with `sum` on a schedule instead.
- **Add an account by using it.** The first credit creates the account. A unit declared with `scoped: true` needs a scope in every account, such as `wallets.account(botId, owner, "main")`; any other unit takes none.

## Accounts and entries

**Problem.** A balance that is the sum of a journal costs a read of the whole journal, and a debit that reads the balance in one request and writes in another lets two debits both pass.

**Idea.** The account stores its balance. A movement reads it and changes it inside one transaction, where MongoDB refuses the write if another transaction changed the account in between. Every change writes one entry in the same transaction, so the journal explains the balance and never computes it.

**Data.** An account in `ledgerAccounts`, unique by `botId`, `owner`, `unit` and `scope`:

```json
{
    "_id": "6741d0…",
    "botId": "6741c2f09a3b5d0012e4a7c1",
    "owner": { "type": "user", "id": "6710a3…" },
    "unit": "shop.points",
    "scope": null,
    "balance": 50,
    "totalIncome": 200,
    "version": 1,
    "createdAt": "2026-11-02T10:00:00Z",
    "updatedAt": "2026-11-03T10:00:00Z"
}
```

`version` is the number of the last movement of the account, from 0. An entry in `ledgerEntries`:

```json
{
    "_id": "6741d1…",
    "botId": "6741c2f09a3b5d0012e4a7c1",
    "accountId": "6741d0…",
    "unit": "shop.points",
    "kind": "purchase",
    "type": "posting",
    "reference": { "type": "purchase", "id": "55" },
    "leg": 0,
    "amount": -150,
    "isIncome": false,
    "effectiveAt": "2026-11-03T10:00:00Z",
    "sequence": 1,
    "balanceAfter": 50,
    "version": 0,
    "createdAt": "2026-11-03T10:00:00Z",
    "updatedAt": "2026-11-03T10:00:00Z"
}
```

`sequence` and `balanceAfter` are the `version` and the `balance` of the account right after the movement. `unit` and `isIncome` are copies, so a sum reads the journal alone. `type` tells the four forms apart:

| `type`         | Own fields                            | Written by                            |
| -------------- | ------------------------------------- | ------------------------------------- |
| `posting`      | `reference`, `leg`                    | `record`                              |
| `reversal`     | `reference`, `leg`, `reversesEntryId` | `reverse`                             |
| `forgiveness`  | `reference`, `leg`                    | `reverse` with `forgive`              |
| `accumulation` | `period`                              | `accumulate`, and changed by it later |

**Walk-through.** A user with 200 points buys for 150, `record` runs inside a transaction.

1. `LedgerService` checks the legs without the database.
2. It reads the entries of the reference and finds none.
3. It sums the legs per account, reads the account that ends lower and checks that 200 covers 150. Nothing is written before this check.
4. `LedgerRepository.post` updates the account. The update returns it with `balance: 50` and `version: 1`.
5. The repository inserts the entry with `sequence: 1` and `balanceAfter: 50`.
6. The service emits `ledger.moved` for the entry, and the transaction commits.

**Edge cases.**

- A balance that can't cover its debit throws `LedgerInsufficientFundsError` with the account, the `amount` that the legs take from it and the `balance` it holds. No leg is written, also not the legs of other accounts.
- The legs of one account count together, in any order: a fee of 100 and a credit of 250 pass on an empty account. `balanceAfter` of the fee is −100; no reader sees that balance, because both entries commit together.
- A unit with `allowNegative: true` is not checked: its balance goes below zero.
- Two transactions that move one account conflict. The later one runs again from the start and checks the new balance.
- A balance, a `totalIncome` or the amount of an accumulation that leaves the range of whole numbers fails the movement with `left the range of whole numbers`.
- Nothing compares a balance with its journal yet, see [the backlog item](../../../../../../docs/backlog/ledger-has-no-reconciliation.md).

## One reference, one event

**Problem.** A request that is sent twice must not move a balance twice, and an action that ran half-way must be safe to run again.

**Idea.** A reference `{ type, id }` names one event. One reference gets one posting and at most one reversal, and a repeat changes nothing.

**Data.** A unique index on `botId`, `reference.type`, `reference.id`, `type` and `leg`.

**Walk-through.** A reward for a task is settled, then settled again with another amount.

1. The first settlement records `task-reward:9:1` with 250.
2. A retry of the same request records `task-reward:9:1` with 250 again. The service finds the posting and returns its entries with `isReplay: true`.
3. The task is reviewed again. The domain reverses `task-reward:9:1` and records `task-reward:9:2` with 300. The revision number lives in the domain.
4. The job that did step 3 fails after the commit and runs again. Both calls are replays, and the journal stays as it was.

**Edge cases.**

- The same reference with other legs throws `is already posted with other legs`: it is a second event under the name of the first, never a repeat.
- A reversed reference stays used. `record` with its old legs returns the old posting and posts nothing.
- Two identical calls at the same time conflict on the account; the loser runs again and finds the posting.
- `findPosting` returns the entries of one reference. To list every movement of a long-lived thing, such as a task with several settlements, the domain keeps the references it used.

## Reversal and forgiveness

**Problem.** A movement that turned out wrong must go, and the journal must still say what happened. A credit that the user already spent can't be taken back in full.

**Idea.** `reverse` writes one `reversal` per entry of the posting, with the opposite amount and the `effectiveAt` of the original. It never changes or deletes an entry. The rule of the unit still holds: a reversal that would leave an account below zero is refused, unless the caller asks to forgive the rest.

**Walk-through.** A user had 100 points, got 250 for a task and spent 250, so the balance is 100. The reward is reversed.

1. `reverse({ botId, reference, now })` reads the account, finds that 100 does not cover 250 and throws `LedgerInsufficientFundsError`. Nothing is written.
2. `reverse({ botId, reference, now, forgive: true })` writes the reversal of −250 with `balanceAfter: -150`.
3. It writes a `forgiveness` of +150 with `balanceAfter: 0` in the same transaction, so no reader sees the balance of −150.

**Edge cases.**

- A reversal of an income entry lowers `totalIncome`. A forgiveness is never income.
- The reversals of one account count together, as the legs of a posting do. An account gets at most one forgiveness, written after all reversals of the call, with the `leg`, the kind and the `effectiveAt` of the last reversal of that account. The sum of the `forgiveness` entries is what the bot wrote off.
- A reversal that only adds to its accounts is never refused.
- A repeat returns the stored reversal with `isReplay: true`; a reference that is not posted throws `is not posted`.

## Accumulation

**Problem.** An action that repeats every second would add a journal document per second for every active user.

**Idea.** `accumulate` adds the movement to one entry per account, kind and period. The balance of the account changes with every call, as for a posting. The domain computes the period, such as the start of the hour.

**Data.** A unique index on `accountId`, `kind` and `period`. After two visits in one hour, a posting between them and one visit in the next hour:

| `sequence` | `type`         | `period` | `amount` | `balanceAfter` |
| ---------- | -------------- | -------- | -------- | -------------- |
| 1          | `posting`      |          | 200      | 205            |
| 2          | `accumulation` | 14:00    | 12       | 212            |
| 3          | `accumulation` | 15:00    | 1        | 213            |

The entry of 14:00 was written with `sequence: 0`. The second visit moved it to 2: an accumulation carries the number, the `balanceAfter` and the `updatedAt` of its last movement. So the numbers of an account have gaps and still sort the entries by their last movement.

**Edge cases.**

- An accumulation has no reference. The ledger does not see a repeat of it and can't reverse it. The domain protects itself, for example with a counter in its own document in the same transaction, and corrects a wrong amount with a posting.
- `effectiveAt` is the period, so a statement counts the whole entry at the start of its period.
- A debit is refused by the same check as in a posting, before anything is written.

## Two views of an account

**Problem.** A reversal is written today and counts for the day of its posting. "What happened to the account" and "how the balance changed" then give different orders.

**Idea.** Two reads, named after the question.

- `history` reads the entries in the order of writing, newest first unless `order: "oldestFirst"`. It takes the `PageRequest` of `page.ts`, so `loadPage` takes it as it is, and an optional period `from` and `to` that filters by `updatedAt`. `balanceAfter` is what the account held right after the entry.
- `statement` reads the entries of a period by `effectiveAt`, oldest first, and computes the balance of every line on read. It returns the `opening` and the `closing` balance too.

**Walk-through.** A user has 100 points. A reward of 250 is recorded on Monday, a purchase of 50 on Tuesday, the reward is reversed on Thursday.

| Line of `statement` | Amount | Balance |     | Line of `history`, oldest first | Amount | `balanceAfter` |
| ------------------- | ------ | ------- | --- | ------------------------------- | ------ | -------------- |
| Monday, reward      | +250   | 350     |     | Monday, reward                  | +250   | 350            |
| Monday, reversal    | −250   | 100     |     | Tuesday, purchase               | −50    | 300            |
| Tuesday, purchase   | −50    | 50      |     | Thursday, reversal              | −250   | 50             |

`balanceAt(account, tuesday)` answers 100, as the statement does: the reward no longer counts.

**Edge cases.**

- Both periods include `from` and exclude `to`. `balanceAt(account, at)` sums the entries before `at`, so it equals the `opening` of a statement that starts at `at`.
- Entries with one `effectiveAt` go by `_id`. A reversal that another pod writes in the same second as its posting can come first, because an `ObjectId` orders two processes only by the second.
- The balance of a statement line is a sum over the entries before it, and `history` over a period scans the entries of the account. Both grow with the journal of that account, not with the period.
- A statement reads its opening balance, its closing balance and its lines in three queries. A movement that commits between them makes the three disagree until the next read.

## Listeners

**Problem.** A domain that counts something from movements, such as progress to a goal, would drift from the journal if it counted after the commit and the pod stopped in between.

**Idea.** The ledger emits `ledger.moved` on the `eventEmitter` of the app, inside the transaction, after all entries of the call are written, once per entry. A listener gets the account, the entry, the `balance` and the `totalIncome` after it, and `tx`. The event carries the movements of every unit, so a listener keeps its own with `unit.owns`:

```ts
eventEmitter.on("ledger.moved", async ({ data }) => {
    if (!points.owns(data.entry)) {
        return;
    }

    await progress.add(data.account.owner, data.entry, data.tx);
});
```

**Data.** `LedgerEvents` in `ledger-events.ts`. Inside the `if`, `data.entry.kind` has the kinds of `points`; before it, the kind is a string.

**Edge cases.**

- The ledger emits with `emitSerial`: the listeners run one after another, and an error of a listener leaves the call as it is. `emit` would run them at once and wrap their errors in an `AggregateError`.
- The entries of the call are written when a listener runs, so the caller lets an error of a listener leave its transaction, which rolls the movement back. A bug in a listener stops every movement.
- A write conflict in a listener is such an error: it keeps the label of MongoDB, and the transaction runs again.
- The callback of a transaction can run several times. A listener writes to MongoDB with `tx` and hands everything else to `tx.afterCommit`.
- A replay emits nothing.
- A listener may record a posting of its own with `tx`. That posting emits `ledger.moved` again, so a listener that forgets `unit.owns` can call itself without end. A listener that expects a refusal of its posting catches `LedgerInsufficientFundsError` itself. One that escapes the listener reaches the caller as a plain `Error`, `A listener of "ledger.moved" let the refusal of its own posting escape`, with the refusal as its `cause`: the caller must not take it for a refusal of its own call, which writes nothing.

## Files

| File                       | Owns                                                                    | Section                                       |
| -------------------------- | ----------------------------------------------------------------------- | --------------------------------------------- |
| `ledger-service.ts`        | The public API, the checks of a call, replays, reversal and forgiveness | [How to use it](#how-to-use-it)               |
| `ledger-unit.ts`           | A declared unit: its kinds, its typed legs and accounts                 | [How to use it](#how-to-use-it)               |
| `ledger-events.ts`         | The event `ledger.moved` and its payload                                | [Listeners](#listeners)                       |
| `ledger-repository.ts`     | Both collections: a movement of a balance with its entry, the reads     | [Accounts and entries](#accounts-and-entries) |
| `ledger-account-entity.ts` | The account document and its key                                        | [Accounts and entries](#accounts-and-entries) |
| `ledger-entry-entity.ts`   | The four forms of an entry                                              | [Accounts and entries](#accounts-and-entries) |
| `ledger-errors.ts`         | `LedgerInsufficientFundsError`                                          | [How to use it](#how-to-use-it)               |
