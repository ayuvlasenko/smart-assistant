import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { createHmac, timingSafeEqual } from "node:crypto";

const webappInitDataUserSchema = Type.Object({
    id: Type.Integer({ minimum: 1 }),
    first_name: Type.String(),
    username: Type.Optional(Type.String()),
    language_code: Type.Optional(Type.String()),
});

export type WebappInitDataUser = Static<typeof webappInitDataUserSchema>;

export type WebappInitDataRejection =
    "malformed" | "signature" | "expired" | "noUser";

export type WebappInitDataCheck =
    | { status: "valid"; user: WebappInitDataUser }
    | { status: "invalid"; reason: WebappInitDataRejection };

export const webappInitDataMaxAgeMilliseconds = 24 * 60 * 60 * 1000;

const maxClockSkewMilliseconds = 60 * 1000;
const hashPattern = /^[0-9a-f]{64}$/;
const authDatePattern = /^\d{1,12}$/;

export function checkWebappInitData(
    initData: string,
    botToken: string,
    now: Date,
): WebappInitDataCheck {
    const fields = [...new URLSearchParams(initData)];
    const values = new Map(fields);
    const hash = values.get("hash") ?? "";
    const authDate = values.get("auth_date") ?? "";

    if (
        values.size !== fields.length ||
        !hashPattern.test(hash) ||
        !authDatePattern.test(authDate)
    ) {
        return { status: "invalid", reason: "malformed" };
    }

    if (!isSignedBy(botToken, fields, hash)) {
        return { status: "invalid", reason: "signature" };
    }

    const authTime = Number(authDate) * 1000;
    const ageMilliseconds = now.getTime() - authTime;

    if (
        ageMilliseconds > webappInitDataMaxAgeMilliseconds ||
        ageMilliseconds < -maxClockSkewMilliseconds
    ) {
        return { status: "invalid", reason: "expired" };
    }

    const user = parseUser(values.get("user"));

    return user
        ? { status: "valid", user }
        : { status: "invalid", reason: "noUser" };
}

export function hashWebappInitData(
    botToken: string,
    fields: [string, string][],
): string {
    // eslint-disable-next-line sonarjs/hardcoded-secret-signatures -- The key that Telegram defines for init data, not a secret.
    const signingKey = createHmac("sha256", "WebAppData")
        .update(botToken)
        .digest();

    return createHmac("sha256", signingKey)
        .update(
            fields
                .filter(([name]) => name !== "hash")
                .sort(([left], [right]) => (left < right ? -1 : 1))
                .map(([name, value]) => `${name}=${value}`)
                .join("\n"),
        )
        .digest("hex");
}

function isSignedBy(
    botToken: string,
    fields: [string, string][],
    hash: string,
): boolean {
    return timingSafeEqual(
        Buffer.from(hashWebappInitData(botToken, fields), "hex"),
        Buffer.from(hash, "hex"),
    );
}

function parseUser(user: string | undefined): WebappInitDataUser | undefined {
    if (user === undefined) {
        return undefined;
    }

    try {
        const parsed: unknown = JSON.parse(user);

        return Value.Check(webappInitDataUserSchema, parsed)
            ? parsed
            : undefined;
    } catch {
        return undefined;
    }
}
