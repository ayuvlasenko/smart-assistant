import websocket, { WebsocketPluginOptions } from "@fastify/websocket";

export const autoConfig: WebsocketPluginOptions = {
    options: { maxPayload: 16 * 1024 },
};

export default websocket;
