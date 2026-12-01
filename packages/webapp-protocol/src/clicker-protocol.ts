import { Number as TNumber, Object as TObject } from "@sinclair/typebox";
import type { WebappSocketProtocol } from "./webapp-socket-protocol.js";

export const clickerProtocol = {
    name: "clicker",
    requests: {
        time: { data: TObject({}), reply: TObject({ time: TNumber() }) },
    },
    events: {},
} satisfies WebappSocketProtocol;
