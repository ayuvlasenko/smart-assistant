import rateLimit from "@fastify/rate-limit";
import { FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { Redis } from "ioredis";
import { resolveClientAddress } from "../../client-address.js";
import { Env } from "../../env.js";

export const rateLimitCommandTimeoutMilliseconds = 1_000;

export default fp(
    async function rateLimitPlugin(fastify: FastifyInstance) {
        const client = fastify
            .getDecorator<Redis>("valkey")
            .duplicate({ commandTimeout: rateLimitCommandTimeoutMilliseconds });

        client.on("error", (err) => {
            fastify.log.warn({ err }, "Valkey rate limit connection error");
        });

        try {
            await client.connect();
        } catch (err) {
            client.disconnect();
            throw err;
        }

        fastify.addHook("onClose", () => {
            client.disconnect();
        });
        fastify.decorate("rateLimitValkey", client);

        await fastify.register(rateLimit, {
            max: fastify.getDecorator<Env>("config").RATE_LIMIT_MAX,
            timeWindow: "1 minute",
            redis: client,
            nameSpace: "rate-limit:http:",
            skipOnError: true,
            keyGenerator: (request) =>
                resolveClientAddress(request) ?? request.ip,
        });
    },
    {
        name: "@fastify/rate-limit",
        dependencies: ["@fastify/env", "valkey"],
    },
);
