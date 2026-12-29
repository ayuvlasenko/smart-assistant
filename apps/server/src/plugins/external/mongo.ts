import mongo, { FastifyMongodbOptions } from "@fastify/mongodb";
import { FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { Db, MongoServerError } from "mongodb";
import { Env } from "../../env.js";

export const autoConfig = (fastify: FastifyInstance): FastifyMongodbOptions => {
    return {
        forceClose: true,
        monitorCommands: true,
        socketTimeoutMS: 30_000,
        url: fastify.getDecorator<Env>("config").DATABASE_URL,
    };
};

export function readMongoDb(fastify: FastifyInstance): Db {
    if (!fastify.mongo.db) {
        throw new Error(
            "MongoDB has no database: DATABASE_URL must name the database in its path",
        );
    }

    return fastify.mongo.db;
}

export function isDuplicateKeyError(err: unknown): boolean {
    return err instanceof MongoServerError && err.code === 11000;
}

export default fp(mongo, {
    name: "@fastify/mongodb",
    dependencies: ["@fastify/env"],
});
