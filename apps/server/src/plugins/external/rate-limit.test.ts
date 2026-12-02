import { Redis } from "ioredis";
import assert from "node:assert/strict";
import { once } from "node:events";
import { describe, it } from "node:test";
import { Env } from "../../env.js";
import { buildTestApp } from "../../test/helper.js";
import { rateLimitCommandTimeoutMilliseconds } from "./rate-limit.js";

void describe("rate limit", () => {
    void it("counts the requests of one client across the pods of a resource", async (t) => {
        const first = await buildTestApp({ t });
        const second = await buildTestApp({
            t,
            resourceName: first.app.getDecorator<Env>("config").RESOURCE_NAME,
        });
        const max = first.app.getDecorator<Env>("config").RATE_LIMIT_MAX;
        const statusCodes: number[] = [];

        for (let request = 0; request < max / 2; request += 1) {
            for (const { app } of [first, second]) {
                statusCodes.push((await app.inject({ url: "/" })).statusCode);
            }
        }

        const refused = await Promise.all(
            [first, second].map(({ app }) => app.inject({ url: "/" })),
        );

        assert.deepEqual([...new Set(statusCodes)], [200]);
        assert.deepEqual(
            refused.map(({ statusCode }) => statusCode),
            [429, 429],
        );
    });

    void it("counts every resource apart", async (t) => {
        const first = await buildTestApp({ t });
        const second = await buildTestApp({ t });
        const max = first.app.getDecorator<Env>("config").RATE_LIMIT_MAX;

        for (let request = 0; request < max; request += 1) {
            await first.app.inject({ url: "/" });
        }

        assert.equal((await first.app.inject({ url: "/" })).statusCode, 429);
        assert.equal((await second.app.inject({ url: "/" })).statusCode, 200);
    });

    void it("lets a request pass when Valkey does not answer", async (t) => {
        const { app } = await buildTestApp({ t });

        const valkey = app.getDecorator<Redis>("rateLimitValkey");

        valkey.disconnect();
        await once(valkey, "end");

        const response = await app.inject({ url: "/metrics" });

        await valkey.connect();

        assert.equal(response.statusCode, 200);
    });

    void it("lets a request pass when Valkey takes a command and never answers", async (t) => {
        const { app } = await buildTestApp({ t });
        const valkey = app.getDecorator<Redis>("rateLimitValkey");

        t.mock.method(valkey.stream, "write", () => true);

        const startedAt = Date.now();
        const response = await app.inject({ url: "/metrics" });
        const waitedMilliseconds = Date.now() - startedAt;

        assert.equal(response.statusCode, 200);
        assert.ok(
            waitedMilliseconds >= rateLimitCommandTimeoutMilliseconds - 50,
        );
        assert.ok(waitedMilliseconds < rateLimitCommandTimeoutMilliseconds * 3);
    });

    void it("doesn't count the liveness probe", async (t) => {
        const { app } = await buildTestApp({ t });

        const live = await app.inject({ url: "/live" });
        const metrics = await app.inject({ url: "/metrics" });

        assert.equal(live.statusCode, 200);
        assert.equal(live.headers["x-ratelimit-limit"], undefined);
        assert.equal(
            metrics.headers["x-ratelimit-limit"],
            String(app.getDecorator<Env>("config").RATE_LIMIT_MAX),
        );
    });
});
