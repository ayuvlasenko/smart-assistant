import Fastify from "fastify";
import { MongoServerError } from "mongodb";
import assert from "node:assert/strict";
import { describe, it, TestContext } from "node:test";
import { createLoggerCollector } from "../../test/logger-collector.js";
import { useTestMongo } from "../../test/mongo.js";
import { MetricsService } from "./metrics-service.js";
import { TransactionTimeoutError } from "./transaction-errors.js";
import {
    TransactionsOptions,
    TransactionsService,
} from "./transactions-service.js";

interface Counter {
    name: string;
    hits: number;
}

const testMongo = useTestMongo();

void describe("TransactionsService", () => {
    void it("stores the writes of the callback together and returns its result", async (t) => {
        const { transactions } = await buildTransactions(t);
        const counters = testMongo.mongo.collection<Counter>("counters");

        const result = await transactions.run("test", async ({ session }) => {
            await counters.insertOne({ name: "a", hits: 1 }, { session });
            await counters.insertOne({ name: "b", hits: 2 }, { session });

            assert.equal(await counters.countDocuments({}), 0);

            return "done";
        });

        assert.equal(result, "done");
        assert.equal(await counters.countDocuments({}), 2);
    });

    void it("stores nothing and runs no effect when the callback fails", async (t) => {
        const { transactions } = await buildTransactions(t);
        const counters = testMongo.mongo.collection<Counter>("counters");
        const effects: string[] = [];

        await assert.rejects(
            transactions.run("test", async (tx) => {
                await counters.insertOne(
                    { name: "a", hits: 1 },
                    { session: tx.session },
                );
                tx.afterCommit(() => {
                    effects.push("effect");
                });

                throw new Error("The action failed");
            }),
            /The action failed/,
        );

        assert.equal(await counters.countDocuments({}), 0);
        assert.deepEqual(effects, []);
    });

    void it("runs the callback again on a write conflict and runs its effect once, after the commit", async (t) => {
        const { transactions, metrics } = await buildTransactions(t);
        const counters = testMongo.mongo.collection<Counter>("counters");
        const effects: number[] = [];
        let attempts = 0;

        await counters.insertOne({ name: "a", hits: 0 });

        await transactions.run("test", async (tx) => {
            attempts += 1;

            const counter = await counters.findOne(
                { name: "a" },
                { session: tx.session },
            );

            if (attempts === 1) {
                await counters.updateOne({ name: "a" }, { $inc: { hits: 10 } });
            }

            await counters.updateOne(
                { name: "a" },
                { $set: { hits: (counter?.hits ?? 0) + 1 } },
                { session: tx.session },
            );
            tx.afterCommit(async () => {
                effects.push(
                    (await counters.findOne({ name: "a" }))?.hits ?? 0,
                );
            });
        });

        assert.equal(attempts, 2);
        assert.deepEqual(effects, [11]);
        assert.match(
            await metrics.metrics(),
            /transaction_attempts_sum\{name="test"\} 2\n/,
        );
    });

    void it("logs a failed effect, runs the next one and returns the result", async (t) => {
        const { transactions, logs } = await buildTransactions(t);
        const effects: string[] = [];

        const result = await transactions.run("test", (tx) => {
            tx.afterCommit(() => {
                throw new Error("The effect failed");
            });
            tx.afterCommit(() => {
                effects.push("second");
            });

            return Promise.resolve("done");
        });

        assert.equal(result, "done");
        assert.deepEqual(effects, ["second"]);
        assert.deepEqual(
            logs
                .readEntries()
                .map(({ msg, err }) => ({ msg, err: err?.message })),
            [
                {
                    msg: "Effect after a transaction commit failed",
                    err: "The effect failed",
                },
            ],
        );
    });

    void it("stops repeating a callback that keeps losing when its time is over", async (t) => {
        const { transactions } = await buildTransactions(t, {
            timeoutMilliseconds: 300,
        });
        const counters = testMongo.mongo.collection<Counter>("counters");
        let attempts = 0;

        await counters.insertOne({ name: "a", hits: 0 });

        await assert.rejects(
            transactions.run("test", async ({ session }) => {
                await counters.findOne({ name: "a" }, { session });
                await counters.updateOne({ name: "a" }, { $inc: { hits: 1 } });
                attempts += 1;

                await counters.updateOne(
                    { name: "a" },
                    { $inc: { hits: 100 } },
                    { session },
                );
            }),
            (err) => {
                assert.ok(err instanceof TransactionTimeoutError);
                assert.ok(err.cause instanceof MongoServerError);
                assert.equal(err.cause.codeName, "WriteConflict");

                return true;
            },
        );

        assert.ok(attempts > 1);
        assert.equal((await counters.findOne({ name: "a" }))?.hits, attempts);
    });
});

async function buildTransactions(
    t: TestContext,
    options?: TransactionsOptions,
) {
    const logs = createLoggerCollector();
    const app = Fastify({ logger: logs.logger });
    const metrics = new MetricsService();

    t.after(() => app.close());
    await app.ready();

    return {
        logs,
        metrics,
        transactions: new TransactionsService(
            testMongo.client,
            app.log,
            metrics,
            options,
        ),
    };
}
