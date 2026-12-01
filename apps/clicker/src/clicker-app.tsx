import { signal } from "@preact/signals";
import { clickerProtocol } from "webapp-protocol/clicker-protocol";
import { openClickerSession, readClickerLaunch } from "./clicker-session.ts";
import { readTelegramWebApp } from "./telegram-web-app.ts";
import { WebappSocket, type WebappSocketStatus } from "./webapp-socket.ts";

type ClickerSocket = WebappSocket<typeof clickerProtocol>;

type ClickerStatus = WebappSocketStatus | "outside";

interface ClickerPong {
    roundTripMilliseconds: number;
    serverTime: number;
}

interface ClickerAppProps {
    readonly socket: ClickerSocket | undefined;
}

const statusTexts: Record<ClickerStatus, string> = {
    connecting: "Connecting…",
    ready: "Connected",
    waiting: "Connection lost, trying again…",
    expired: "The session is over. Close the game and open it again.",
    forbidden: "You have no access to the game in this bot.",
    outside: "Open the game from the bot in Telegram.",
};

const status = signal<ClickerStatus>("connecting");
const pong = signal<ClickerPong | undefined>(undefined);
const pingError = signal(false);

export function startClicker(): ClickerSocket | undefined {
    const webApp = readTelegramWebApp();
    const launch = readClickerLaunch(window.location.search, webApp?.initData);

    if (!launch) {
        status.value = "outside";
        return undefined;
    }

    const socket = new WebappSocket({
        protocol: clickerProtocol,
        url: `${window.location.origin.replace("http", "ws")}/api/clicker/socket`,
        openSession: () => openClickerSession(launch),
        onStatus: (next) => {
            status.value = next;
        },
    });
    const resume = () => {
        socket.resume();
    };

    socket.start();
    webApp?.onEvent("activated", resume);
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
            resume();
        }
    });

    return socket;
}

export function ClickerApp({ socket }: ClickerAppProps) {
    const ping = async () => {
        if (!socket) {
            return;
        }

        const startedAt = performance.now();

        try {
            const { time } = await socket.request("time", {});

            pong.value = {
                roundTripMilliseconds: Math.round(
                    performance.now() - startedAt,
                ),
                serverTime: time,
            };
            pingError.value = false;
        } catch {
            pingError.value = true;
        }
    };

    return (
        <main class="clicker">
            <h1>Clicker</h1>
            <p class="clicker-status" data-status={status.value}>
                {statusTexts[status.value]}
            </p>
            <button
                type="button"
                disabled={status.value !== "ready"}
                onClick={() => void ping()}
            >
                Ping
            </button>
            <p class="clicker-pong">{describePing()}</p>
        </main>
    );
}

function describePing(): string {
    if (pingError.value) {
        return "The server did not answer.";
    }

    if (!pong.value) {
        return "";
    }

    return `${pong.value.roundTripMilliseconds} ms · server time ${new Date(pong.value.serverTime).toLocaleTimeString()}`;
}
