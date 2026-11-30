import {
    hashWebappInitData,
    WebappInitDataUser,
} from "../plugins/app/webapp/webapp-init-data.js";

export const testWebappBotToken = process.env.TELEGRAM_BOT_TOKEN ?? "";

export interface BuildWebappInitDataOptions {
    botToken?: string;
    user?: WebappInitDataUser;
    authDate?: Date;
}

export function buildWebappInitData({
    botToken = testWebappBotToken,
    user = { id: 987655001, first_name: "Ann" },
    authDate = new Date(),
}: BuildWebappInitDataOptions = {}): string {
    const fields: [string, string][] = [
        ["query_id", "AAHdF6IQAAAAAN0XohDhrOrc"],
        ["user", JSON.stringify(user)],
        ["auth_date", String(Math.floor(authDate.getTime() / 1000))],
    ];

    return new URLSearchParams([
        ...fields,
        ["hash", hashWebappInitData(botToken, fields)],
    ]).toString();
}
