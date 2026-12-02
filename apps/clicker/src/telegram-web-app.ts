import type { WebApp } from "telegram-web-app";

export function readTelegramWebApp(): WebApp | undefined {
    const { Telegram } = window as Partial<Pick<Window, "Telegram">>;

    return Telegram?.WebApp;
}
