import rateLimit from "@fastify/rate-limit";
import { FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { Redis } from "ioredis";
import { resolveClientAddress } from "../../client-address.js";
import { Env } from "../../env.js";

export const autoConfig = (fastify: FastifyInstance) => {
    return {
        max: fastify.getDecorator<Env>("config").RATE_LIMIT_MAX,
        timeWindow: "1 minute",
        redis: fastify.getDecorator<Redis>("valkey"),
        nameSpace: "rate-limit:http:",
        skipOnError: true,
        keyGenerator: (request: {
            ip: string;
            headers: Record<string, string | string[] | undefined>;
        }) => {
            return resolveClientAddress(request) ?? request.ip;
        },
    };
};

export default fp(rateLimit, {
    name: "@fastify/rate-limit",
    dependencies: ["@fastify/env", "valkey"],
});
