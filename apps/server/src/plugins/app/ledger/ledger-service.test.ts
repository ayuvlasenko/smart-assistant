import Emittery from "emittery";
import Fastify from "fastify";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { useTestMongo } from "../../../test/mongo.js";
import { MetricsService } from "../metrics-service.js";
import { TransactionsService } from "../transactions-service.js";
import { LedgerAccountEntity, LedgerOwner } from "./ledger-account-entity.js";
import { LedgerEntryEntity } from "./ledger-entry-entity.js";
import { LedgerInsufficientFundsError } from "./ledger-errors.js";
import { LedgerEvents } from "./ledger-events.js";
import { LedgerRepository } from "./ledger-repository.js";
import { LedgerService } from "./ledger-service.js";
import { LedgerLeg } from "./ledger-unit.js";

const testMongo = useTestMongo();
const botId = "bot-a";
const alice: LedgerOwner = { type: "user", id: "alice" };
const bob: LedgerOwner = { type: "user", id: "bob" };
const sunday = new Date("2026-11-01T10:00:00.000Z");
const monday = new Date("2026-11-02T10:00:00.000Z");
const tuesday = new Date("2026-11-03T10:00:00.000Z");
const thursday = new Date("2026-11-05T10:00:00.000Z");
const friday = new Date("2026-11-06T10:00:00.000Z");
const firstPage = { skip: 0, limit: 20 };

void describe("LedgerService record", () => {
    void it("applies every leg of a posting and numbers the entries of an account", async () => {
        const { ledger, points, items } = buildLedger();

        await ledger.record({
            botId,
            reference: { type: "order", id: "1" },
            legs: [points.leg({ owner: alice, amount: 200, kind: "accrual" })],
            now: monday,
        });

        const { entries, isReplay } = await ledger.record({
            botId,
            reference: { type: "purchase", id: "55" },
            legs: [
                points.leg({ owner: alice, amount: -150, kind: "redemption" }),
                items.leg({ owner: alice, amount: 1, kind: "purchase" }),
            ],
            now: tuesday,
        });

        assert.equal(isReplay, false);
        assert.deepEqual(entries.map(summaryOf), [
            {
                type: "posting",
                unit: "shop.points",
                kind: "redemption",
                amount: -150,
                sequence: 1,
                balanceAfter: 50,
            },
            {
                type: "posting",
                unit: "shop.items",
                kind: "purchase",
                amount: 1,
                sequence: 0,
                balanceAfter: 1,
            },
        ]);
        assert.deepEqual(await ledger.balance(points.account(botId, alice)), {
            balance: 50,
            totalIncome: 200,
        });
        assert.deepEqual(await ledger.balance(items.account(botId, alice)), {
            balance: 1,
            totalIncome: 0,
        });
    });

    void it("leaves nothing when one leg can't be covered", async () => {
        const { ledger, points, items } = buildLedger();

        await accrue(
            ledger,
            points.leg({ owner: alice, amount: 100, kind: "accrual" }),
        );

        await assert.rejects(
            ledger.record({
                botId,
                reference: { type: "purchase", id: "55" },
                legs: [
                    items.leg({ owner: alice, amount: 1, kind: "purchase" }),
                    points.leg({
                        owner: alice,
                        amount: -150,
                        kind: "redemption",
                    }),
                ],
                now: tuesday,
            }),
            (err) =>
                err instanceof LedgerInsufficientFundsError &&
                err.amount === -150 &&
                err.balance === 100 &&
                err.account.unit === "shop.points",
        );

        assert.equal(
            (await ledger.balance(points.account(botId, alice))).balance,
            100,
        );
        assert.equal(
            (await ledger.balance(items.account(botId, alice))).balance,
            0,
        );
        assert.equal(
            (await ledger.history(items.account(botId, alice), firstPage))
                .total,
            0,
        );
    });

    void it("weighs the legs of one account together, in any order", async () => {
        const { ledger, points } = buildLedger();
        const account = points.account(botId, alice);
        const swap = (id: string, fee: number, gift: number) =>
            ledger.record({
                botId,
                reference: { type: "swap", id },
                legs: [
                    points.leg({
                        owner: alice,
                        amount: fee,
                        kind: "redemption",
                    }),
                    points.leg({ owner: alice, amount: gift, kind: "gift" }),
                ],
                now: monday,
            });

        const { entries } = await swap("1", -100, 250);

        assert.deepEqual(
            entries.map(({ amount, balanceAfter }) => [amount, balanceAfter]),
            [
                [-100, -100],
                [250, 150],
            ],
        );

        await assert.rejects(
            swap("2", -200, 40),
            (err) =>
                err instanceof LedgerInsufficientFundsError &&
                err.amount === -160 &&
                err.balance === 150,
        );
        assert.equal((await ledger.balance(account)).balance, 150);

        await swap("3", -200, 50);

        assert.equal((await ledger.balance(account)).balance, 0);
    });

    void it("writes nothing on a refusal, so a caller that catches it keeps its transaction", async () => {
        const { ledger, points, items, transactions } = buildLedger();
        const orders = testMongo.mongo.collection("orders");
        const purchase = {
            botId,
            reference: { type: "purchase", id: "55" },
            legs: [
                items.leg({ owner: alice, amount: 1, kind: "purchase" }),
                points.leg({ owner: alice, amount: -150, kind: "redemption" }),
            ],
            now: tuesday,
        };

        await accrue(
            ledger,
            points.leg({ owner: alice, amount: 100, kind: "accrual" }),
        );
        await transactions.run("order", async (tx) => {
            try {
                await ledger.record(purchase, tx);
            } catch (err) {
                assert.ok(err instanceof LedgerInsufficientFundsError);
                await orders.insertOne(
                    { number: 1, status: "refused" },
                    { session: tx.session },
                );
            }
        });

        assert.equal(await orders.countDocuments({ status: "refused" }), 1);
        assert.equal(
            (await ledger.balance(items.account(botId, alice))).balance,
            0,
        );
        assert.deepEqual(
            await ledger.findPosting(botId, purchase.reference),
            [],
        );

        await ledger.record({
            botId,
            reference: { type: "order", id: "2" },
            legs: [points.leg({ owner: alice, amount: 50, kind: "accrual" })],
            now: tuesday,
        });

        assert.equal((await ledger.record(purchase)).isReplay, false);
        assert.equal(
            (await ledger.balance(items.account(botId, alice))).balance,
            1,
        );
        assert.equal(
            (await ledger.balance(points.account(botId, alice))).balance,
            0,
        );
    });

    void it("refuses a debit from an account that does not exist", async () => {
        const { ledger, points } = buildLedger();

        await assert.rejects(
            ledger.record({
                botId,
                reference: { type: "purchase", id: "55" },
                legs: [
                    points.leg({
                        owner: alice,
                        amount: -1,
                        kind: "redemption",
                    }),
                ],
                now: monday,
            }),
            LedgerInsufficientFundsError,
        );
    });

    void it("returns the stored posting when the same reference comes again", async () => {
        const { ledger, points } = buildLedger();
        const posting = {
            botId,
            reference: { type: "order", id: "1" },
            legs: [points.leg({ owner: alice, amount: 200, kind: "accrual" })],
            now: monday,
        };

        const first = await ledger.record(posting);
        const second = await ledger.record({ ...posting, now: tuesday });

        assert.equal(second.isReplay, true);
        assert.deepEqual(second.entries, first.entries);
        assert.deepEqual(await ledger.balance(points.account(botId, alice)), {
            balance: 200,
            totalIncome: 200,
        });
    });

    void it("refuses a reference that is posted with other legs", async () => {
        const { ledger, points } = buildLedger();
        const reference = { type: "order", id: "1" };

        await ledger.record({
            botId,
            reference,
            legs: [points.leg({ owner: alice, amount: 200, kind: "accrual" })],
            now: monday,
        });

        for (const legs of [
            [points.leg({ owner: alice, amount: 400, kind: "accrual" })],
            [points.leg({ owner: bob, amount: 200, kind: "accrual" })],
            [points.leg({ owner: alice, amount: 200, kind: "gift" })],
            [
                points.leg({ owner: alice, amount: 200, kind: "accrual" }),
                points.leg({ owner: bob, amount: 200, kind: "accrual" }),
            ],
        ]) {
            await assert.rejects(
                ledger.record({ botId, reference, legs, now: tuesday }),
                /Ledger reference order:1 is already posted with other legs/,
            );
        }

        assert.equal(
            (await ledger.balance(points.account(botId, alice))).balance,
            200,
        );
        assert.equal(
            (await ledger.balance(points.account(botId, bob))).balance,
            0,
        );
    });

    void it("counts income apart from the balance", async () => {
        const { ledger, points } = buildLedger();

        await ledger.record({
            botId,
            reference: { type: "order", id: "1" },
            legs: [
                points.leg({ owner: alice, amount: 200, kind: "accrual" }),
                points.leg({ owner: alice, amount: 50, kind: "gift" }),
            ],
            now: monday,
        });
        await ledger.record({
            botId,
            reference: { type: "purchase", id: "55" },
            legs: [
                points.leg({ owner: alice, amount: -100, kind: "redemption" }),
            ],
            now: tuesday,
        });

        assert.deepEqual(await ledger.balance(points.account(botId, alice)), {
            balance: 150,
            totalIncome: 200,
        });
    });

    void it("refuses a wrong call before it writes anything", async () => {
        const { ledger, points, wallets } = buildLedger();
        const other = buildLedger("shop.stars");
        const leg = points.leg({ owner: alice, amount: 5, kind: "gift" });
        const wrong: [LedgerLeg[], RegExp][] = [
            [[], /needs at least one leg/],
            [[{ ...leg, kind: "bonus" }], /does not declare the kind "bonus"/],
            [[{ ...leg, amount: 0 }], /whole number other than zero/],
            [[{ ...leg, amount: 1.5 }], /whole number other than zero/],
            [[{ ...leg, amount: 2 ** 53 }], /whole number other than zero/],
            [
                [points.leg({ owner: alice, amount: -5, kind: "accrual" })],
                /Income kind "accrual" .* takes a positive amount/,
            ],
            [[leg, leg], /one account and one kind/],
            [
                [leg, { ...leg, owner: { id: "alice", type: "user" } }],
                /one account and one kind/,
            ],
            [[{ ...leg, scope: "main" }], /takes no scope/],
            [
                [wallets.leg({ owner: alice, amount: 5, kind: "deposit" })],
                /needs a scope/,
            ],
            [
                [other.points.leg({ owner: alice, amount: 5, kind: "gift" })],
                /Ledger unit "shop.stars" is not declared/,
            ],
        ];

        for (const [legs, message] of wrong) {
            await assert.rejects(
                ledger.record({
                    botId,
                    reference: { type: "order", id: "1" },
                    legs,
                    now: monday,
                }),
                message,
            );
        }

        assert.equal(await entriesCount(), 0);
        assert.throws(
            () => ledger.unit("shop.points", { kinds: { gift: {} } }),
            /Ledger unit "shop.points" is already declared/,
        );
        assert.throws(
            () => ledger.unit("points", { kinds: { gift: {} } }),
            /must be named <domain>.<name>/,
        );
    });

    void it("never takes a balance below zero when debits arrive at once", async () => {
        const { ledger, points } = buildLedger();

        await accrue(
            ledger,
            points.leg({ owner: alice, amount: 300, kind: "accrual" }),
        );

        const results = await Promise.allSettled(
            Array.from({ length: 40 }, (_, index) =>
                ledger.record({
                    botId,
                    reference: { type: "purchase", id: String(index) },
                    legs: [
                        points.leg({
                            owner: alice,
                            amount: -10,
                            kind: "redemption",
                        }),
                    ],
                    now: tuesday,
                }),
            ),
        );
        const refused = results.filter(
            (result) =>
                result.status === "rejected" &&
                result.reason instanceof LedgerInsufficientFundsError,
        );
        const history = await ledger.history(points.account(botId, alice), {
            skip: 0,
            limit: 100,
            order: "oldestFirst",
        });

        assert.equal(refused.length, 10);
        assert.equal(results.length - refused.length, 30);
        assert.equal(
            (await ledger.balance(points.account(botId, alice))).balance,
            0,
        );
        assert.deepEqual(
            history.items.map(({ sequence }) => sequence),
            Array.from({ length: 31 }, (_, index) => index),
        );
        assert.equal(history.items.at(-1)?.balanceAfter, 0);
    });

    void it("posts once when one reference arrives twice at the same time", async () => {
        const { ledger, points } = buildLedger();
        const posting = {
            botId,
            reference: { type: "order", id: "1" },
            legs: [points.leg({ owner: alice, amount: 200, kind: "accrual" })],
            now: monday,
        };

        const results = await Promise.all(
            Array.from({ length: 5 }, () => ledger.record(posting)),
        );

        assert.equal(results.filter(({ isReplay }) => !isReplay).length, 1);
        assert.equal(
            (await ledger.balance(points.account(botId, alice))).balance,
            200,
        );
        assert.equal(await entriesCount(), 1);
    });

    void it("joins the transaction of its caller: both writes land or neither", async () => {
        const { ledger, points, transactions } = buildLedger();
        const orders = testMongo.mongo.collection("orders");
        const place = (isPaid: boolean) =>
            transactions.run("order", async (tx) => {
                await orders.insertOne({ number: 1 }, { session: tx.session });
                await ledger.record(
                    {
                        botId,
                        reference: { type: "order", id: "1" },
                        legs: [
                            points.leg({
                                owner: alice,
                                amount: 200,
                                kind: "accrual",
                            }),
                        ],
                        now: monday,
                    },
                    tx,
                );

                if (!isPaid) {
                    throw new Error("The order is not paid");
                }
            });

        await assert.rejects(place(false), /The order is not paid/);

        assert.equal(await orders.countDocuments({}), 0);
        assert.equal(
            (await ledger.balance(points.account(botId, alice))).balance,
            0,
        );

        await place(true);

        assert.equal(await orders.countDocuments({}), 1);
        assert.equal(
            (await ledger.balance(points.account(botId, alice))).balance,
            200,
        );
    });

    void it("keeps the scopes of one owner apart", async () => {
        const { ledger, wallets } = buildLedger();

        await ledger.record({
            botId,
            reference: { type: "deposit", id: "1" },
            legs: [
                wallets.leg({
                    owner: alice,
                    scope: "main",
                    amount: 5,
                    kind: "deposit",
                }),
                wallets.leg({
                    owner: alice,
                    scope: "spare",
                    amount: 7,
                    kind: "deposit",
                }),
            ],
            now: monday,
        });

        assert.equal(
            (await ledger.balance(wallets.account(botId, alice, "main")))
                .balance,
            5,
        );
        assert.equal(
            (await ledger.balance(wallets.account(botId, alice, "spare")))
                .balance,
            7,
        );
        await assert.rejects(
            ledger.balance(wallets.account(botId, alice)),
            /needs a scope/,
        );
    });

    void it("doesn't find the account of another bot", async () => {
        const { ledger, points } = buildLedger();
        const reference = { type: "order", id: "1" };
        const legs = [
            points.leg({ owner: alice, amount: 200, kind: "accrual" }),
        ];

        await ledger.record({ botId, reference, legs, now: monday });

        const other = points.account("bot-b", alice);

        assert.deepEqual(await ledger.balance(other), {
            balance: 0,
            totalIncome: 0,
        });
        assert.equal((await ledger.history(other, firstPage)).total, 0);
        assert.deepEqual(await ledger.findPosting("bot-b", reference), []);
        assert.equal(await ledger.balanceAt(other, friday), 0);
        assert.equal(
            await ledger.sum({
                botId: "bot-b",
                unit: points,
                from: sunday,
                to: friday,
            }),
            0,
        );

        const posted = await ledger.record({
            botId: "bot-b",
            reference,
            legs: [points.leg({ owner: alice, amount: 7, kind: "accrual" })],
            now: monday,
        });

        assert.equal(posted.isReplay, false);
        assert.equal((await ledger.balance(other)).balance, 7);
        assert.equal(
            (await ledger.balance(points.account(botId, alice))).balance,
            200,
        );
    });
});

void describe("LedgerService reverse", () => {
    void it("writes a reversal that mirrors the posting and takes its effective time", async () => {
        const { ledger, points, items } = buildLedger();
        const reference = { type: "purchase", id: "55" };

        await accrue(
            ledger,
            points.leg({ owner: alice, amount: 200, kind: "accrual" }),
        );

        const { entries: posted } = await ledger.record({
            botId,
            reference,
            legs: [
                points.leg({ owner: alice, amount: -150, kind: "redemption" }),
                items.leg({ owner: alice, amount: 1, kind: "purchase" }),
            ],
            now: tuesday,
        });
        const { entries, isReplay } = await ledger.reverse({
            botId,
            reference,
            now: thursday,
        });

        assert.equal(isReplay, false);
        assert.deepEqual(
            entries.map((entry) => ({
                ...summaryOf(entry),
                effectiveAt: entry.effectiveAt,
                createdAt: entry.createdAt,
                reverses: entry.type === "reversal" && entry.reversesEntryId,
            })),
            [
                {
                    type: "reversal",
                    unit: "shop.points",
                    kind: "redemption",
                    amount: 150,
                    sequence: 2,
                    balanceAfter: 200,
                    effectiveAt: tuesday,
                    createdAt: thursday,
                    reverses: posted[0]?._id,
                },
                {
                    type: "reversal",
                    unit: "shop.items",
                    kind: "purchase",
                    amount: -1,
                    sequence: 1,
                    balanceAfter: 0,
                    effectiveAt: tuesday,
                    createdAt: thursday,
                    reverses: posted[1]?._id,
                },
            ],
        );
    });

    void it("takes the income of a reversed posting back", async () => {
        const { ledger, points } = buildLedger();
        const reference = { type: "order", id: "1" };

        await ledger.record({
            botId,
            reference,
            legs: [
                points.leg({ owner: alice, amount: 200, kind: "accrual" }),
                points.leg({ owner: alice, amount: 50, kind: "gift" }),
            ],
            now: monday,
        });
        await ledger.reverse({ botId, reference, now: tuesday });

        assert.deepEqual(await ledger.balance(points.account(botId, alice)), {
            balance: 0,
            totalIncome: 0,
        });
    });

    void it("returns the stored reversal on a repeat and refuses an unknown reference", async () => {
        const { ledger, points } = buildLedger();
        const reference = { type: "order", id: "1" };

        await ledger.record({
            botId,
            reference,
            legs: [points.leg({ owner: alice, amount: 200, kind: "accrual" })],
            now: monday,
        });

        const first = await ledger.reverse({ botId, reference, now: tuesday });
        const second = await ledger.reverse({
            botId,
            reference,
            now: thursday,
        });

        assert.equal(second.isReplay, true);
        assert.deepEqual(second.entries, first.entries);
        assert.equal(
            (await ledger.balance(points.account(botId, alice))).balance,
            0,
        );
        await assert.rejects(
            ledger.reverse({
                botId,
                reference: { type: "order", id: "2" },
                now: tuesday,
            }),
            /Ledger reference order:2 is not posted/,
        );
        await assert.rejects(
            ledger.record({
                botId,
                reference,
                legs: [
                    points.leg({ owner: alice, amount: 300, kind: "accrual" }),
                ],
                now: thursday,
            }),
            /already posted with other legs/,
        );
    });

    void it("refuses to reverse what is spent, and forgives the rest when asked", async () => {
        const { ledger, points } = buildLedger();
        const reference = { type: "task-reward", id: "9:1" };

        await ledger.record({
            botId,
            reference: { type: "welcome", id: "alice" },
            legs: [points.leg({ owner: alice, amount: 100, kind: "gift" })],
            now: sunday,
        });
        await ledger.record({
            botId,
            reference,
            legs: [points.leg({ owner: alice, amount: 250, kind: "accrual" })],
            now: monday,
        });
        await ledger.record({
            botId,
            reference: { type: "purchase", id: "55" },
            legs: [
                points.leg({ owner: alice, amount: -250, kind: "redemption" }),
            ],
            now: tuesday,
        });

        await assert.rejects(
            ledger.reverse({ botId, reference, now: thursday }),
            LedgerInsufficientFundsError,
        );
        assert.deepEqual(await ledger.balance(points.account(botId, alice)), {
            balance: 100,
            totalIncome: 250,
        });

        const { entries } = await ledger.reverse({
            botId,
            reference,
            now: thursday,
            forgive: true,
        });

        assert.deepEqual(
            entries.map((entry) => ({
                ...summaryOf(entry),
                isIncome: entry.isIncome,
                effectiveAt: entry.effectiveAt,
            })),
            [
                {
                    type: "reversal",
                    unit: "shop.points",
                    kind: "accrual",
                    amount: -250,
                    sequence: 3,
                    balanceAfter: -150,
                    isIncome: true,
                    effectiveAt: monday,
                },
                {
                    type: "forgiveness",
                    unit: "shop.points",
                    kind: "accrual",
                    amount: 150,
                    sequence: 4,
                    balanceAfter: 0,
                    isIncome: false,
                    effectiveAt: monday,
                },
            ],
        );
        assert.deepEqual(await ledger.balance(points.account(botId, alice)), {
            balance: 0,
            totalIncome: 0,
        });
        assert.equal(
            (
                await ledger.reverse({
                    botId,
                    reference,
                    now: friday,
                    forgive: true,
                })
            ).isReplay,
            true,
        );
    });

    void it("weighs the reversal of several legs of one account together", async () => {
        const { ledger, points } = buildLedger();
        const account = points.account(botId, alice);
        const reference = { type: "task-reward", id: "9:1" };

        await ledger.record({
            botId,
            reference,
            legs: [
                points.leg({ owner: alice, amount: 250, kind: "accrual" }),
                points.leg({ owner: alice, amount: -100, kind: "redemption" }),
            ],
            now: monday,
        });
        await ledger.record({
            botId,
            reference: { type: "welcome", id: "alice" },
            legs: [points.leg({ owner: alice, amount: 50, kind: "gift" })],
            now: tuesday,
        });

        const { entries } = await ledger.reverse({
            botId,
            reference,
            now: thursday,
            forgive: true,
        });

        assert.deepEqual(
            entries.map(({ type, amount, balanceAfter }) => [
                type,
                amount,
                balanceAfter,
            ]),
            [
                ["reversal", -250, -50],
                ["reversal", 100, 50],
            ],
        );
        assert.deepEqual(await ledger.balance(account), {
            balance: 50,
            totalIncome: 0,
        });
    });

    void it("reverses a covered posting of several legs without forgiving", async () => {
        const { ledger, points } = buildLedger();
        const reference = { type: "swap", id: "1" };

        await ledger.record({
            botId,
            reference,
            legs: [
                points.leg({ owner: alice, amount: 100, kind: "accrual" }),
                points.leg({ owner: alice, amount: -100, kind: "redemption" }),
            ],
            now: monday,
        });

        const { entries } = await ledger.reverse({
            botId,
            reference,
            now: tuesday,
        });

        assert.deepEqual(
            entries.map(({ type, amount }) => [type, amount]),
            [
                ["reversal", -100],
                ["reversal", 100],
            ],
        );
        assert.equal(
            (await ledger.balance(points.account(botId, alice))).balance,
            0,
        );
    });

    void it("forgives once per account, after the last of its reversals", async () => {
        const { ledger, points } = buildLedger();
        const reference = { type: "task-reward", id: "9:1" };

        await ledger.record({
            botId,
            reference,
            legs: [
                points.leg({ owner: alice, amount: 250, kind: "accrual" }),
                points.leg({ owner: alice, amount: 50, kind: "gift" }),
                points.leg({ owner: bob, amount: 10, kind: "gift" }),
            ],
            now: monday,
        });
        await ledger.record({
            botId,
            reference: { type: "purchase", id: "55" },
            legs: [
                points.leg({ owner: alice, amount: -280, kind: "redemption" }),
            ],
            now: tuesday,
        });

        await assert.rejects(
            ledger.reverse({ botId, reference, now: thursday }),
            (err) =>
                err instanceof LedgerInsufficientFundsError &&
                err.amount === -300 &&
                err.balance === 20,
        );

        const { entries } = await ledger.reverse({
            botId,
            reference,
            now: thursday,
            forgive: true,
        });

        assert.deepEqual(
            entries.map((entry) => [
                entry.type,
                entry.kind,
                entry.amount,
                entry.balanceAfter,
                entry.type !== "accumulation" && entry.leg,
            ]),
            [
                ["reversal", "accrual", -250, -230, 0],
                ["reversal", "gift", -50, -280, 1],
                ["reversal", "gift", -10, 0, 2],
                ["forgiveness", "gift", 280, 0, 1],
            ],
        );
        assert.deepEqual(await ledger.balance(points.account(botId, alice)), {
            balance: 0,
            totalIncome: 0,
        });
    });

    void it("writes nothing when a reversal is refused inside the transaction of its caller", async () => {
        const { ledger, points, items, transactions } = buildLedger();
        const reference = { type: "purchase", id: "55" };
        const use = (amount: number, id: string) =>
            ledger.record({
                botId,
                reference: { type: "use", id },
                legs: [items.leg({ owner: alice, amount, kind: "purchase" })],
                now: tuesday,
            });

        await accrue(
            ledger,
            points.leg({ owner: alice, amount: 150, kind: "accrual" }),
        );
        await ledger.record({
            botId,
            reference,
            legs: [
                points.leg({ owner: alice, amount: -150, kind: "redemption" }),
                items.leg({ owner: alice, amount: 1, kind: "purchase" }),
            ],
            now: monday,
        });
        await use(-1, "1");

        await transactions.run("refund", async (tx) => {
            await assert.rejects(
                ledger.reverse({ botId, reference, now: thursday }, tx),
                LedgerInsufficientFundsError,
            );
        });

        assert.equal(
            (await ledger.balance(points.account(botId, alice))).balance,
            0,
        );
        assert.equal((await ledger.findPosting(botId, reference)).length, 2);

        await use(1, "2");

        const { entries, isReplay } = await ledger.reverse({
            botId,
            reference,
            now: thursday,
        });

        assert.equal(isReplay, false);
        assert.equal(entries.length, 2);
        assert.equal(
            (await ledger.balance(points.account(botId, alice))).balance,
            150,
        );
        assert.equal(
            (await ledger.balance(items.account(botId, alice))).balance,
            0,
        );
    });

    void it("lets a unit that allows a negative balance go below zero", async () => {
        const { ledger, credit } = buildLedger();
        const reference = { type: "loan", id: "1" };

        await ledger.record({
            botId,
            reference,
            legs: [credit.leg({ owner: alice, amount: 500, kind: "loan" })],
            now: monday,
        });
        await ledger.record({
            botId,
            reference: { type: "fee", id: "1" },
            legs: [credit.leg({ owner: alice, amount: -700, kind: "fee" })],
            now: tuesday,
        });

        const { entries } = await ledger.reverse({
            botId,
            reference,
            now: thursday,
        });

        assert.deepEqual(entries.map(summaryOf), [
            {
                type: "reversal",
                unit: "shop.credit",
                kind: "loan",
                amount: -500,
                sequence: 2,
                balanceAfter: -700,
            },
        ]);
    });
});

void describe("LedgerService accumulate", () => {
    void it("merges the movements of a period into one entry that carries the last number", async () => {
        const { ledger, points } = buildLedger();
        const account = points.account(botId, alice);
        const hour = new Date("2026-11-02T14:00:00.000Z");
        const nextHour = new Date("2026-11-02T15:00:00.000Z");
        const visit = (period: Date, amount: number, now: string) =>
            ledger.accumulate({
                botId,
                period,
                legs: [points.leg({ owner: alice, amount, kind: "visit" })],
                now: new Date(now),
            });

        await visit(hour, 5, "2026-11-02T14:01:00.000Z");
        await ledger.record({
            botId,
            reference: { type: "order", id: "1" },
            legs: [points.leg({ owner: alice, amount: 200, kind: "accrual" })],
            now: new Date("2026-11-02T14:10:00.000Z"),
        });
        await visit(hour, 7, "2026-11-02T14:20:00.000Z");
        await visit(nextHour, 1, "2026-11-02T15:02:00.000Z");

        const history = await ledger.history(account, firstPage);

        assert.deepEqual(
            history.items.map((entry) => ({
                ...summaryOf(entry),
                period: entry.type === "accumulation" && entry.period,
                effectiveAt: entry.effectiveAt,
                version: entry.version,
            })),
            [
                {
                    type: "accumulation",
                    unit: "shop.points",
                    kind: "visit",
                    amount: 1,
                    sequence: 3,
                    balanceAfter: 213,
                    period: nextHour,
                    effectiveAt: nextHour,
                    version: 0,
                },
                {
                    type: "accumulation",
                    unit: "shop.points",
                    kind: "visit",
                    amount: 12,
                    sequence: 2,
                    balanceAfter: 212,
                    period: hour,
                    effectiveAt: hour,
                    version: 1,
                },
                {
                    type: "posting",
                    unit: "shop.points",
                    kind: "accrual",
                    amount: 200,
                    sequence: 1,
                    balanceAfter: 205,
                    period: false,
                    effectiveAt: new Date("2026-11-02T14:10:00.000Z"),
                    version: 0,
                },
            ],
        );
        assert.equal(history.total, 3);
        assert.deepEqual(await ledger.balance(account), {
            balance: 213,
            totalIncome: 213,
        });
    });

    void it("fails a movement that takes a balance, an income or an entry out of the whole numbers", async () => {
        const { ledger, points } = buildLedger();
        const most = Number.MAX_SAFE_INTEGER;
        const post = (
            id: string,
            amount: number,
            kind: "accrual" | "redemption",
        ) =>
            ledger.record({
                botId,
                reference: { type: "order", id },
                legs: [points.leg({ owner: alice, amount, kind })],
                now: monday,
            });
        const give = (amount: number) =>
            ledger.accumulate({
                botId,
                period: monday,
                legs: [points.leg({ owner: alice, amount, kind: "gift" })],
                now: monday,
            });
        const message = /left the range of whole numbers/;

        await post("1", most, "accrual");
        await assert.rejects(post("2", 2, "accrual"), message);

        await post("3", -most, "redemption");
        await assert.rejects(post("4", 2, "accrual"), message);

        await give(most);
        await post("5", -most, "redemption");
        await assert.rejects(give(2), message);

        assert.deepEqual(await ledger.balance(points.account(botId, alice)), {
            balance: 0,
            totalIncome: most,
        });
    });

    void it("refuses an accumulated debit that the balance can't cover", async () => {
        const { ledger, points } = buildLedger();
        const spend = (amount: number) =>
            ledger.accumulate({
                botId,
                period: monday,
                legs: [
                    points.leg({ owner: alice, amount, kind: "redemption" }),
                ],
                now: monday,
            });

        await accrue(
            ledger,
            points.leg({ owner: alice, amount: 10, kind: "accrual" }),
        );
        await spend(-6);

        await assert.rejects(spend(-6), LedgerInsufficientFundsError);
        assert.equal(
            (await ledger.balance(points.account(botId, alice))).balance,
            4,
        );
    });
});

void describe("LedgerService listeners", () => {
    void it("calls a listener inside the transaction, with the balance after each movement, and a unit tells its entries apart", async () => {
        const { ledger, points, items, events } = buildLedger();
        const progress = testMongo.mongo.collection("progress");
        const seen: unknown[] = [];

        events.on("ledger.moved", async ({ data }) => {
            const { account, entry, balance, totalIncome, tx } = data;

            if (!points.owns(entry)) {
                return;
            }

            seen.push({
                owner: account.owner.id,
                type: entry.type,
                kind: entry.kind,
                balance,
                totalIncome,
            });
            await progress.insertOne(
                { owner: account.owner.id, amount: entry.amount },
                { session: tx.session },
            );
        });

        await ledger.record({
            botId,
            reference: { type: "order", id: "1" },
            legs: [
                points.leg({ owner: alice, amount: 200, kind: "accrual" }),
                points.leg({ owner: alice, amount: 50, kind: "gift" }),
                items.leg({ owner: alice, amount: 1, kind: "purchase" }),
            ],
            now: monday,
        });
        await ledger.accumulate({
            botId,
            period: monday,
            legs: [points.leg({ owner: alice, amount: 3, kind: "visit" })],
            now: monday,
        });
        await ledger.reverse({
            botId,
            reference: { type: "order", id: "1" },
            now: tuesday,
        });

        assert.deepEqual(seen, [
            {
                owner: "alice",
                type: "posting",
                kind: "accrual",
                balance: 200,
                totalIncome: 200,
            },
            {
                owner: "alice",
                type: "posting",
                kind: "gift",
                balance: 250,
                totalIncome: 200,
            },
            {
                owner: "alice",
                type: "accumulation",
                kind: "visit",
                balance: 253,
                totalIncome: 203,
            },
            {
                owner: "alice",
                type: "reversal",
                kind: "accrual",
                balance: 53,
                totalIncome: 3,
            },
            {
                owner: "alice",
                type: "reversal",
                kind: "gift",
                balance: 3,
                totalIncome: 3,
            },
        ]);
        assert.equal(await progress.countDocuments({}), 5);
    });

    void it("rolls the movement back when a listener fails, and calls no listener on a replay", async () => {
        const { ledger, points, events } = buildLedger();
        const progress = testMongo.mongo.collection("progress");
        const posting = {
            botId,
            reference: { type: "order", id: "1" },
            legs: [points.leg({ owner: alice, amount: 200, kind: "accrual" })],
            now: monday,
        };
        let calls = 0;
        let isBroken = true;

        events.on("ledger.moved", async ({ data: { tx } }) => {
            calls += 1;
            await progress.insertOne({ call: calls }, { session: tx.session });

            if (isBroken) {
                throw new Error("The listener failed");
            }
        });

        await assert.rejects(
            ledger.record(posting),
            (err) =>
                err instanceof Error && err.message === "The listener failed",
        );

        assert.equal(
            (await ledger.balance(points.account(botId, alice))).balance,
            0,
        );
        assert.equal(await entriesCount(), 0);
        assert.equal(await progress.countDocuments({}), 0);

        isBroken = false;
        await ledger.record(posting);
        await ledger.record(posting);

        assert.equal(calls, 2);
        assert.equal(await progress.countDocuments({}), 1);
    });
});

void describe("LedgerService listeners that post", () => {
    void it("fails the movement with its own error when the posting of a listener is refused", async () => {
        const { ledger, points, items, transactions, events } = buildLedger();
        const purchase = {
            botId,
            reference: { type: "purchase", id: "55" },
            legs: [items.leg({ owner: alice, amount: 1, kind: "purchase" })],
            now: monday,
        };

        events.on("ledger.moved", async ({ data: { account, entry, tx } }) => {
            if (!items.owns(entry)) {
                return;
            }

            await ledger.record(
                {
                    botId: account.botId,
                    reference: { type: "fee", id: entry._id.toHexString() },
                    legs: [
                        points.leg({
                            owner: account.owner,
                            amount: -150,
                            kind: "redemption",
                        }),
                    ],
                    now: entry.createdAt,
                },
                tx,
            );
        });
        await accrue(
            ledger,
            points.leg({ owner: alice, amount: 100, kind: "accrual" }),
        );

        const isSubscriberFailure = (err: unknown) =>
            err instanceof Error &&
            !(err instanceof LedgerInsufficientFundsError) &&
            err.message ===
                'A listener of "ledger.moved" let the refusal of its own posting escape' &&
            err.cause instanceof LedgerInsufficientFundsError;

        await assert.rejects(ledger.record(purchase), isSubscriberFailure);
        await assert.rejects(
            transactions.run("order", (tx) => ledger.record(purchase, tx)),
            isSubscriberFailure,
        );

        assert.equal(
            (await ledger.balance(items.account(botId, alice))).balance,
            0,
        );
        assert.equal(
            (await ledger.balance(points.account(botId, alice))).balance,
            100,
        );

        await ledger.record({
            botId,
            reference: { type: "order", id: "2" },
            legs: [points.leg({ owner: alice, amount: 50, kind: "accrual" })],
            now: monday,
        });
        await ledger.record(purchase);

        assert.equal(
            (await ledger.balance(items.account(botId, alice))).balance,
            1,
        );
        assert.equal(
            (await ledger.balance(points.account(botId, alice))).balance,
            0,
        );
    });

    void it("runs the movement again when a listener meets a write conflict", async () => {
        const { ledger, points, events } = buildLedger();
        const progress = testMongo.mongo.collection<{
            owner: string;
            hits: number;
        }>("progress");
        let calls = 0;

        await progress.insertOne({ owner: "alice", hits: 0 });
        events.on("ledger.moved", async ({ data: { tx } }) => {
            calls += 1;

            if (calls === 1) {
                await progress.updateOne(
                    { owner: "alice" },
                    { $inc: { hits: 10 } },
                );
            }

            await progress.updateOne(
                { owner: "alice" },
                { $inc: { hits: 1 } },
                { session: tx.session },
            );
        });

        const { isReplay } = await ledger.record({
            botId,
            reference: { type: "order", id: "1" },
            legs: [points.leg({ owner: alice, amount: 200, kind: "accrual" })],
            now: monday,
        });

        assert.equal(isReplay, false);
        assert.equal(calls, 2);
        assert.equal((await progress.findOne({ owner: "alice" }))?.hits, 11);
        assert.equal(
            (await ledger.balance(points.account(botId, alice))).balance,
            200,
        );
        assert.equal(await entriesCount(), 1);
    });

    void it("goes on when a listener catches the refusal of its own posting", async () => {
        const { ledger, points, items, events } = buildLedger();
        const refused: number[] = [];

        events.on("ledger.moved", async ({ data: { account, entry, tx } }) => {
            if (!items.owns(entry)) {
                return;
            }

            try {
                await ledger.record(
                    {
                        botId: account.botId,
                        reference: { type: "fee", id: entry._id.toHexString() },
                        legs: [
                            points.leg({
                                owner: account.owner,
                                amount: -150,
                                kind: "redemption",
                            }),
                        ],
                        now: entry.createdAt,
                    },
                    tx,
                );
            } catch (err) {
                if (!(err instanceof LedgerInsufficientFundsError)) {
                    throw err;
                }

                refused.push(err.balance);
            }
        });

        await ledger.record({
            botId,
            reference: { type: "purchase", id: "55" },
            legs: [items.leg({ owner: alice, amount: 1, kind: "purchase" })],
            now: monday,
        });

        assert.deepEqual(refused, [0]);
        assert.equal(
            (await ledger.balance(items.account(botId, alice))).balance,
            1,
        );
        assert.equal(await entriesCount(), 1);
    });
});

void describe("LedgerService reads", () => {
    void it("pages the history in both orders and over a period of writing", async () => {
        const { ledger, points } = buildLedger();
        const account = points.account(botId, alice);
        const days = [sunday, monday, tuesday, thursday, friday];

        for (const [index, now] of days.entries()) {
            await ledger.record({
                botId,
                reference: { type: "order", id: String(index) },
                legs: [
                    points.leg({
                        owner: alice,
                        amount: index + 1,
                        kind: "accrual",
                    }),
                ],
                now,
            });
        }

        const amountsOf = async (
            request: Parameters<typeof ledger.history>[1],
        ) => {
            const { items, total } = await ledger.history(account, request);

            return { amounts: items.map(({ amount }) => amount), total };
        };

        assert.deepEqual(await amountsOf({ skip: 0, limit: 2 }), {
            amounts: [5, 4],
            total: 5,
        });
        assert.deepEqual(await amountsOf({ skip: 4, limit: 2 }), {
            amounts: [1],
            total: 5,
        });
        assert.deepEqual(
            await amountsOf({ skip: 1, limit: 2, order: "oldestFirst" }),
            { amounts: [2, 3], total: 5 },
        );
        assert.deepEqual(
            await amountsOf({ skip: 0, limit: 20, from: monday, to: thursday }),
            { amounts: [3, 2], total: 2 },
        );
        assert.deepEqual(await amountsOf({ skip: 0, limit: 20, to: monday }), {
            amounts: [1],
            total: 1,
        });
    });

    void it("shows in a statement how the balance changed, with a late reversal at the time of its posting", async () => {
        const { ledger, points } = buildLedger();
        const account = points.account(botId, alice);
        const reward = { type: "task-reward", id: "9:1" };

        await ledger.record({
            botId,
            reference: { type: "welcome", id: "alice" },
            legs: [points.leg({ owner: alice, amount: 100, kind: "gift" })],
            now: sunday,
        });
        await ledger.record({
            botId,
            reference: reward,
            legs: [points.leg({ owner: alice, amount: 250, kind: "accrual" })],
            now: monday,
        });
        await ledger.record({
            botId,
            reference: { type: "purchase", id: "55" },
            legs: [
                points.leg({ owner: alice, amount: -50, kind: "redemption" }),
            ],
            now: tuesday,
        });
        await ledger.reverse({ botId, reference: reward, now: thursday });

        const linesOf = async (
            period: Parameters<typeof ledger.statement>[1],
            page = firstPage,
        ) => {
            const statement = await ledger.statement(account, period, page);

            return {
                opening: statement.opening,
                lines: statement.items.map(({ entry, balance }) => [
                    entry.type,
                    entry.amount,
                    balance,
                ]),
                closing: statement.closing,
                total: statement.total,
            };
        };

        assert.deepEqual(await linesOf({ from: monday, to: friday }), {
            opening: 100,
            lines: [
                ["posting", 250, 350],
                ["reversal", -250, 100],
                ["posting", -50, 50],
            ],
            closing: 50,
            total: 3,
        });
        assert.deepEqual(
            await linesOf({ from: monday, to: friday }, { skip: 2, limit: 5 }),
            {
                opening: 100,
                lines: [["posting", -50, 50]],
                closing: 50,
                total: 3,
            },
        );
        assert.deepEqual(await linesOf({}), {
            opening: 0,
            lines: [
                ["posting", 100, 100],
                ["posting", 250, 350],
                ["reversal", -250, 100],
                ["posting", -50, 50],
            ],
            closing: 50,
            total: 4,
        });
        assert.equal(await ledger.balanceAt(account, tuesday), 100);
        assert.equal(await ledger.balanceAt(account, monday), 100);
        assert.equal(await ledger.balanceAt(account, sunday), 0);
        assert.deepEqual(
            (await ledger.history(account, firstPage)).items.map(
                ({ amount, balanceAfter }) => [amount, balanceAfter],
            ),
            [
                [-250, 50],
                [-50, 300],
                [250, 350],
                [100, 100],
            ],
        );
    });

    void it("sums a unit over a period, across accounts and by kind", async () => {
        const { ledger, points } = buildLedger();
        const post = (id: string, leg: LedgerLeg, now: Date) =>
            ledger.record({
                botId,
                reference: { type: "order", id },
                legs: [leg],
                now,
            });

        await post(
            "1",
            points.leg({ owner: alice, amount: 200, kind: "accrual" }),
            monday,
        );
        await post(
            "2",
            points.leg({ owner: bob, amount: 70, kind: "accrual" }),
            tuesday,
        );
        await post(
            "3",
            points.leg({ owner: bob, amount: 30, kind: "gift" }),
            tuesday,
        );
        await post(
            "4",
            points.leg({ owner: alice, amount: -20, kind: "redemption" }),
            thursday,
        );
        await post(
            "5",
            points.leg({ owner: alice, amount: 9, kind: "accrual" }),
            friday,
        );

        assert.equal(
            await ledger.sum({ botId, unit: points, from: monday, to: friday }),
            280,
        );
        assert.equal(
            await ledger.sum({
                botId,
                unit: points,
                from: monday,
                to: friday,
                kinds: ["accrual"],
            }),
            270,
        );
        assert.equal(
            await ledger.sum({
                botId,
                unit: points,
                from: tuesday,
                kinds: ["accrual", "gift"],
            }),
            109,
        );
    });

    void it("finds a posting by its reference, and a unit narrows its entries", async () => {
        const { ledger, points, items } = buildLedger();
        const reference = { type: "purchase", id: "55" };

        await accrue(
            ledger,
            points.leg({ owner: alice, amount: 200, kind: "accrual" }),
        );
        await ledger.record({
            botId,
            reference,
            legs: [
                points.leg({ owner: alice, amount: -150, kind: "redemption" }),
                items.leg({ owner: alice, amount: 1, kind: "purchase" }),
            ],
            now: tuesday,
        });
        await ledger.reverse({ botId, reference, now: thursday });

        const entries = await ledger.findPosting(botId, reference);
        const kinds: (
            "accrual" | "gift" | "redemption" | "visit" | "legacy"
        )[] = entries
            .filter((entry) => points.owns(entry))
            .map(({ kind }) => kind);

        assert.deepEqual(kinds, ["redemption", "redemption"]);
        assert.deepEqual(
            entries.map(({ type, unit }) => [type, unit]),
            [
                ["posting", "shop.points"],
                ["reversal", "shop.points"],
                ["posting", "shop.items"],
                ["reversal", "shop.items"],
            ],
        );
    });

    void it("refuses to read an entry whose kind is not declared any more", async () => {
        const { ledger, points } = buildLedger();
        const reference = { type: "order", id: "1" };

        await ledger.record({
            botId,
            reference,
            legs: [points.leg({ owner: alice, amount: 5, kind: "legacy" })],
            now: monday,
        });

        const later = new LedgerService(
            buildRepository(),
            buildTransactions(),
            new Emittery<LedgerEvents>(),
        );
        const trimmed = later.unit("shop.points", { kinds: { gift: {} } });
        const message =
            /has the kind "legacy" that unit "shop.points" does not declare/;

        await assert.rejects(
            later.history(trimmed.account(botId, alice), firstPage),
            message,
        );
        await assert.rejects(
            later.statement(trimmed.account(botId, alice), {}, firstPage),
            message,
        );
        await assert.rejects(later.findPosting(botId, reference), message);
        assert.equal(
            (await later.balance(trimmed.account(botId, alice))).balance,
            5,
        );
    });
});

function buildLedger(pointsName = "shop.points") {
    const transactions = buildTransactions();
    const events = new Emittery<LedgerEvents>();
    const ledger = new LedgerService(buildRepository(), transactions, events);

    return {
        ledger,
        transactions,
        events,
        points: ledger.unit(pointsName, {
            kinds: {
                accrual: { income: true },
                visit: { income: true },
                gift: {},
                redemption: {},
                legacy: {},
            },
        }),
        items: ledger.unit("shop.items", { kinds: { purchase: {} } }),
        credit: ledger.unit("shop.credit", {
            allowNegative: true,
            kinds: { loan: {}, fee: {} },
        }),
        wallets: ledger.unit("shop.wallets", {
            scoped: true,
            kinds: { deposit: {} },
        }),
    };
}

function buildRepository(): LedgerRepository {
    return new LedgerRepository(
        testMongo.mongo.collection<LedgerAccountEntity>("ledgerAccounts"),
        testMongo.mongo.collection<LedgerEntryEntity>("ledgerEntries"),
    );
}

function buildTransactions(): TransactionsService {
    return new TransactionsService(
        testMongo.client,
        Fastify({ logger: false }).log,
        new MetricsService(),
    );
}

async function accrue(ledger: LedgerService, leg: LedgerLeg): Promise<void> {
    await ledger.record({
        botId,
        reference: { type: "order", id: `seed-${leg.owner.id}` },
        legs: [leg],
        now: sunday,
    });
}

function entriesCount(): Promise<number> {
    return testMongo.mongo.collection("ledgerEntries").countDocuments({});
}

function summaryOf({
    type,
    unit,
    kind,
    amount,
    sequence,
    balanceAfter,
}: LedgerEntryEntity) {
    return { type, unit, kind, amount, sequence, balanceAfter };
}
