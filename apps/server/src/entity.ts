import { Document, ObjectId, UpdateFilter } from "mongodb";

export interface BaseEntity {
    _id: ObjectId;
    version: number;
    createdAt: Date;
    updatedAt: Date;
}

export type EntityStamp = Pick<
    BaseEntity,
    "version" | "createdAt" | "updatedAt"
>;

export function createdStamp(now: Date): EntityStamp {
    return { version: 0, createdAt: now, updatedAt: now };
}

export function withUpdateStamp<TEntity extends EntityStamp>(
    change: UpdateFilter<TEntity>,
    now: Date,
): UpdateFilter<TEntity> {
    return {
        ...change,
        $set: { ...change.$set, updatedAt: now },
        $inc: { ...change.$inc, version: 1 },
    } as unknown as UpdateFilter<TEntity>;
}

export function updateStampStage(now: Date): Document {
    return {
        $set: {
            createdAt: { $ifNull: ["$createdAt", now] },
            updatedAt: now,
            version: { $add: [{ $ifNull: ["$version", -1] }, 1] },
        },
    };
}
