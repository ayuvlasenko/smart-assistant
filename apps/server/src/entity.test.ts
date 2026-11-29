import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    BaseEntity,
    createdStamp,
    updateStampStage,
    withUpdateStamp,
} from "./entity.js";
import { useTestMongo } from "./test/mongo.js";

interface Counter extends BaseEntity {
    name: string;
    hits: number;
}

const testMongo = useTestMongo();
const created = new Date("2026-01-01T10:00:00.000Z");
const changed = new Date("2026-01-02T10:00:00.000Z");

void describe("Entity stamp", () => {
    void it("starts a new document at version 0 with one time in both dates", () => {
        assert.deepEqual(createdStamp(created), {
            version: 0,
            createdAt: created,
            updatedAt: created,
        });
    });

    void it("adds the stamp to an update and keeps its own $set and $inc", async () => {
        const counters = testMongo.mongo.collection<Counter>("counters");
        const { insertedId } = await counters.insertOne({
            name: "visits",
            hits: 1,
            ...createdStamp(created),
        } as Counter);

        const counter = await counters.findOneAndUpdate(
            { _id: insertedId },
            withUpdateStamp<Counter>(
                { $set: { name: "views" }, $inc: { hits: 2 } },
                changed,
            ),
            { returnDocument: "after" },
        );

        assert.deepEqual(counter, {
            _id: insertedId,
            name: "views",
            hits: 3,
            version: 1,
            createdAt: created,
            updatedAt: changed,
        });
    });

    void it("stamps a pipeline update that creates the document and one that changes it", async () => {
        const counters = testMongo.mongo.collection<Counter>("counters");
        const hit = (now: Date) =>
            counters.findOneAndUpdate(
                { name: "visits" },
                [
                    {
                        $set: {
                            hits: { $add: [{ $ifNull: ["$hits", 0] }, 1] },
                        },
                    },
                    updateStampStage(now),
                ],
                { upsert: true, returnDocument: "after" },
            );

        const first = await hit(created);
        const second = await hit(changed);

        assert.deepEqual(
            [first, second].map((counter) => ({
                hits: counter?.hits,
                version: counter?.version,
                createdAt: counter?.createdAt,
                updatedAt: counter?.updatedAt,
            })),
            [
                { hits: 1, version: 0, createdAt: created, updatedAt: created },
                { hits: 2, version: 1, createdAt: created, updatedAt: changed },
            ],
        );
    });

    void it("gives a creation date to a stored document that has none", async () => {
        const counters = testMongo.mongo.collection<Counter>("counters");
        const { insertedId } = await counters.insertOne({
            name: "visits",
            hits: 1,
            version: 4,
            updatedAt: created,
        } as Counter);

        const counter = await counters.findOneAndUpdate(
            { _id: insertedId },
            [updateStampStage(changed)],
            { returnDocument: "after" },
        );

        assert.deepEqual(
            {
                version: counter?.version,
                createdAt: counter?.createdAt,
                updatedAt: counter?.updatedAt,
            },
            { version: 5, createdAt: changed, updatedAt: changed },
        );
    });
});
