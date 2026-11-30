import { Locales } from "../i18n-service.js";

const en = {
    section: "Clicker",
    playGrant: "Play the clicker",
    command: "Play the clicker",
    playText: "The game opens in a window inside Telegram.",
    playButton: "🎮 Play",
    menuButton: "Play",
} as const;

export const clickerLocales: Locales<typeof en> = {
    en,
    uk: {
        section: "Клікер",
        playGrant: "Грати в клікер",
        command: "Грати в клікер",
        playText: "Гра відкривається у вікні всередині Telegram.",
        playButton: "🎮 Грати",
        menuButton: "Грати",
    },
    ru: {
        section: "Кликер",
        playGrant: "Играть в кликер",
        command: "Играть в кликер",
        playText: "Игра открывается в окне внутри Telegram.",
        playButton: "🎮 Играть",
        menuButton: "Играть",
    },
};

declare module "i18next" {
    interface ResourceNamespaceMap {
        clicker: typeof en;
    }
}
