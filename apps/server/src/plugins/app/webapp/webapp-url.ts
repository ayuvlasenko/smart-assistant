import { Env } from "../../../env.js";

export type WebappUrlConfig = Pick<
    Env,
    "DOMAIN" | "ENVIRONMENT" | "RESOURCE_NAME" | "WEBAPP_URL"
>;

export function resolveWebappUrl(
    config: WebappUrlConfig,
    app: string,
    botTelegramId: string,
): string {
    return new URL(
        `/${app}/?bot=${botTelegramId}`,
        config.WEBAPP_URL ?? originOf(config),
    ).toString();
}

function originOf({
    DOMAIN,
    ENVIRONMENT,
    RESOURCE_NAME,
}: WebappUrlConfig): string {
    const origin = new URL(DOMAIN);

    if (ENVIRONMENT === "preview") {
        origin.hostname = `${RESOURCE_NAME}.${origin.hostname}`;
    }

    return origin.toString();
}
