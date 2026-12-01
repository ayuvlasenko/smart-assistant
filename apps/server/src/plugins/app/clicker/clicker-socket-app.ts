import { clickerProtocol } from "webapp-protocol/clicker-protocol";
import { TelegramGuard } from "../telegram/telegram-guard.js";
import { WebappSocketApp } from "../webapp/webapp-socket-connection.js";

export function createClickerSocketApp(
    guard: TelegramGuard,
): WebappSocketApp<typeof clickerProtocol> {
    return {
        protocol: clickerProtocol,
        guard,
        requests: {
            time: () => ({ time: Date.now() }),
        },
    };
}
