import {
    Integer,
    Optional,
    type Static,
    Number as TNumber,
    Object as TObject,
    type TSchema,
    String as TString,
    Unknown,
} from "@sinclair/typebox";

export interface WebappSocketRequest {
    data: TSchema;
    reply?: TSchema;
}

export interface WebappSocketProtocol {
    name: string;
    requests: Record<string, WebappSocketRequest>;
    events: Record<string, TSchema>;
}

export type WebappSocketRequestType<P extends WebappSocketProtocol> =
    keyof P["requests"] & string;

export type WebappSocketRepliedType<P extends WebappSocketProtocol> = {
    [K in WebappSocketRequestType<P>]: P["requests"][K] extends {
        reply: TSchema;
    }
        ? K
        : never;
}[WebappSocketRequestType<P>];

export type WebappSocketSilentType<P extends WebappSocketProtocol> = Exclude<
    WebappSocketRequestType<P>,
    WebappSocketRepliedType<P>
>;

export type WebappSocketEventType<P extends WebappSocketProtocol> =
    keyof P["events"] & string;

export type WebappSocketRequestData<
    P extends WebappSocketProtocol,
    K extends WebappSocketRequestType<P>,
> = Static<P["requests"][K]["data"]>;

export type WebappSocketReply<
    P extends WebappSocketProtocol,
    K extends WebappSocketRequestType<P>,
> = P["requests"][K] extends { reply: infer R extends TSchema }
    ? Static<R>
    : void;

export type WebappSocketEventData<
    P extends WebappSocketProtocol,
    K extends WebappSocketEventType<P>,
> = Static<P["events"][K]>;

export type WebappSocketMessage = Static<typeof webappSocketMessageSchema>;

export const webappSocketMessageSchema = TObject({
    type: TString(),
    id: Optional(Integer()),
    data: Optional(Unknown()),
});

export const webappSocketTransport = {
    name: "transport",
    requests: {
        auth: { data: TObject({ token: TString() }), reply: TObject({}) },
        ping: { data: TObject({}), reply: TObject({ time: TNumber() }) },
    },
    events: {},
} satisfies WebappSocketProtocol;

export const webappSocketReplyType = "reply";

export const webappSocketCloseCodes = {
    badMessage: 4400,
    unauthorized: 4401,
    forbidden: 4403,
    idle: 4408,
    tooManyMessages: 4429,
} as const;

export function listReservedWebappSocketTypes(
    protocol: WebappSocketProtocol,
): string[] {
    return [
        ...Object.keys(protocol.requests).filter((type) =>
            Object.hasOwn(webappSocketTransport.requests, type),
        ),
        ...Object.keys(protocol.events).filter(
            (type) => type === webappSocketReplyType,
        ),
    ];
}
