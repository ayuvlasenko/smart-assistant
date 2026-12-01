import {
    FastifyPluginAsyncTypebox,
    Type,
} from "@fastify/type-provider-typebox";
import {
    webappSessionBodySchema,
    webappSessionSchema,
} from "webapp-protocol/webapp-session-protocol";
import { WebappSessions } from "../../../plugins/app/webapp/webapp-sessions.js";

const unauthorizedErrorSchema = Type.Object({
    message: Type.Literal("Unauthorized"),
    error: Type.Literal("Unauthorized"),
    statusCode: Type.Literal(401),
});

const plugin: FastifyPluginAsyncTypebox = async (fastify) => {
    const webappSessions =
        fastify.getDecorator<WebappSessions>("webappSessions");

    fastify.post(
        "/session",
        {
            schema: {
                tags: ["webapp"],
                summary: "Exchange the init data of a Mini App for a session",
                body: webappSessionBodySchema,
                response: {
                    200: webappSessionSchema,
                    401: unauthorizedErrorSchema,
                },
            },
        },
        async (request, reply) => {
            const token = await webappSessions.open(
                request.body.bot,
                request.body.initData,
            );

            return token ? { token } : reply.unauthorized();
        },
    );
};

export default plugin;
