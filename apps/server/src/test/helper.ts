import Fastify, {
    FastifyInstance,
    FastifyPluginAsync,
    FastifyServerOptions,
} from "fastify";
import fp from "fastify-plugin";
import { Redis } from "ioredis";
import { TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import serviceApp, { options } from "../app.js";
import { Env } from "../env.js";
import { WebappSocketTimeouts } from "../plugins/app/webapp/webapp-socket-connection.js";
import { valkeyKeyPrefixOf } from "../plugins/external/kv-valkey.js";
import { buildTestMongo } from "./mongo.js";
import {
    buildTelegramApiServiceMock,
    TelegramApiServiceMock,
} from "./telegram-api-service-mock.js";
import { createTestResourceName, deleteKeysByPrefix } from "./valkey.js";

const pressureWaitMilliseconds = 15_000;

interface BuildOptions {
    t: TestContext;
    logger?: FastifyServerOptions["logger"];
    telegramApiService?: TelegramApiServiceMock;
    environment?: Env["ENVIRONMENT"];
    resourceName?: string;
    databaseName?: string;
    webappSocketTimeouts?: Partial<WebappSocketTimeouts>;
    plugins?: FastifyPluginAsync[];
}

export async function buildTestApp({ t, ...opts }: BuildOptions) {
    const resourceName = opts.resourceName ?? createTestResourceName();
    const telegramApiService =
        opts.telegramApiService ?? buildTelegramApiServiceMock({ t });
    const { client, databaseName, mongo } = await buildTestMongo({
        databaseName: opts.databaseName,
    });

    t.after(async () => {
        try {
            await mongo.dropDatabase();
        } finally {
            await client.close();
        }
    });

    const app = Fastify({
        logger: opts.logger ?? false,
        ...options,
    });

    t.after(async () => {
        try {
            if (app.hasDecorator("valkey")) {
                await deleteKeysByPrefix(
                    app.getDecorator<Redis>("valkey"),
                    valkeyKeyPrefixOf(resourceName),
                );
            }
        } finally {
            await app.close();
        }
    });

    app.register(fp(serviceApp), {
        telegramApiFactory: () => telegramApiService,
        database: databaseName,
        webappSocketTimeouts: opts.webappSocketTimeouts,
    });

    for (const plugin of opts.plugins ?? []) {
        app.register(plugin);
    }

    await withEnv(
        {
            ENVIRONMENT: opts.environment ?? "production",
            RESOURCE_NAME: resourceName,
            INVITE_TOKEN: undefined,
            BOTS_ENCRYPTION_KEY: undefined,
        },
        () => app.ready(),
    );
    await waitUntilNotUnderPressure(app);

    return { app, telegramApiService, databaseName };
}

async function waitUntilNotUnderPressure(app: FastifyInstance): Promise<void> {
    const deadline = Date.now() + pressureWaitMilliseconds;

    while (app.isUnderPressure()) {
        if (Date.now() > deadline) {
            throw new Error(
                `The test app stays under pressure after ${pressureWaitMilliseconds} ms: is MongoDB or Valkey down?`,
            );
        }

        await setTimeout(50);
    }
}

async function withEnv(
    overrides: Record<string, string | undefined>,
    fn: () => PromiseLike<unknown>,
): Promise<void> {
    const previous = Object.keys(overrides).map(
        (key) => [key, process.env[key]] as const,
    );

    applyEnv(Object.entries(overrides));

    try {
        await fn();
    } finally {
        applyEnv(previous);
    }
}

function applyEnv(
    values: Iterable<readonly [string, string | undefined]>,
): void {
    for (const [key, value] of values) {
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }
}
