import * as v from "valibot";

export interface ClickerLaunch {
    bot: string;
    initData: string;
}

export class SessionRefusedError extends Error {
    constructor() {
        super("The server refused the init data");
    }
}

export const clickerSessionTimeoutMilliseconds = 8_000;

const refusedStatusCodes = [400, 401];
const sessionSchema = v.object({ token: v.string() });

export function readClickerLaunch(
    search: string,
    initData: string | undefined,
): ClickerLaunch | undefined {
    const bot = new URLSearchParams(search).get("bot");

    return bot && initData ? { bot, initData } : undefined;
}

export async function openClickerSession(
    launch: ClickerLaunch,
    request: typeof fetch = fetch,
): Promise<string> {
    const deadline = new AbortController();
    const timer = setTimeout(() => {
        deadline.abort();
    }, clickerSessionTimeoutMilliseconds);

    try {
        const response = await request("/api/webapp/session", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(launch),
            signal: deadline.signal,
        });

        if (refusedStatusCodes.includes(response.status)) {
            throw new SessionRefusedError();
        }

        if (!response.ok) {
            throw new Error(
                `The session request failed with ${response.status}`,
            );
        }

        return v.parse(sessionSchema, await response.json()).token;
    } finally {
        clearTimeout(timer);
    }
}
