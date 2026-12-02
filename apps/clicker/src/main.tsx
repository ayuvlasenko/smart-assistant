import { render } from "preact";
import { ClickerApp, startClicker } from "./clicker-app.tsx";
import "./clicker.css";
import { readTelegramWebApp } from "./telegram-web-app.ts";

const webApp = readTelegramWebApp();
const root = document.getElementById("app");

if (!root) {
    throw new Error("The page has no #app element");
}

render(<ClickerApp socket={startClicker()} />, root);
webApp?.ready();
webApp?.expand();
