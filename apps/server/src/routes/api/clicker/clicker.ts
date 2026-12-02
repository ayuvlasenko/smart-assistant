import { FastifyInstance } from "fastify";
import { AccessService } from "../../../plugins/app/access/access-service.js";
import { ClickerSubjects } from "../../../plugins/app/clicker/clicker-handlers.js";
import { createClickerSocketApp } from "../../../plugins/app/clicker/clicker-socket-app.js";
import { WebappSockets } from "../../../plugins/app/webapp/webapp-sockets.js";

export default async function (fastify: FastifyInstance) {
    const webappSockets = fastify.getDecorator<WebappSockets>("webappSockets");
    const clickerSocketApp = createClickerSocketApp(
        fastify
            .getDecorator<AccessService>("accessService")
            .subjects<ClickerSubjects>()
            .guard("use", "Clicker"),
    );

    fastify.get("/socket", { websocket: true }, (socket, request) => {
        webappSockets.accept(socket, clickerSocketApp, request.log);
    });
}
