# Webapp

This directory lets a Telegram Mini App talk to the server as a user of a bot. It checks the init data that Telegram gives the page, keeps the session of the page in Valkey, and runs the WebSocket of a page: the token, the access check, the heartbeat, the requests of a domain and the events to its users. A feature domain owns its page, its routes and its protocol; `clicker` is the first one.

- [Constraints](#constraints)
- [Adding a web app to a domain](#adding-a-web-app-to-a-domain)
- [Sessions](#sessions)
- [Sockets](#sockets)
- [The URL of a web app](#the-url-of-a-web-app)
- [Files](#files)

## Constraints

The [Mini Apps documentation](https://core.telegram.org/bots/webapps) of Telegram sets these:

- Telegram gives the page `initData` once, when the page opens: a query string with the user, `auth_date` and `hash`. `auth_date` is the time when the page was opened, and the string never changes while the page lives.
- `hash` is the HMAC-SHA-256 of the other fields, sorted by name and joined as `name=value` lines. Its key is the HMAC-SHA-256 of the bot token with the key `WebAppData`. So only Telegram and the server of the bot can sign init data, and the check needs the token of the bot.
- Init data does not name the bot. The server has to learn from somewhere else which token to check it with.
- A Main Mini App, its preview media and a direct link `t.me/<bot>/<app>` are set only in @BotFather. The Bot API sets only the menu button, see [Bots](../bots/README.md#the-menu-button).
- Telegram Web opens a Mini App in an iframe. A cookie of the page is a third-party cookie there, and Safari blocks those.

The WebSocket API of a browser sets one more: `new WebSocket(url)` sends no custom header, so a token can travel only in the URL or in a message.

## Adding a web app to a domain

1. Serve the page under `/<app>/`, see `apps/clicker/`.
2. Send the user the URL from `resolveWebappUrl(config, "<app>", bot.telegramId)` in a `web_app` button. It carries the bot as `?bot=<telegramId>`.
3. The page posts `{ bot, initData }` to `POST /api/webapp/session` and keeps the `token` of the answer in memory.
4. Declare the messages of the page in `packages/webapp-protocol`, see [its README](../../../../../../packages/webapp-protocol/README.md). `clickerProtocol` is the reference:

    ```ts
    export const clickerProtocol = {
        name: "clicker",
        requests: {
            time: { data: TObject({}), reply: TObject({ time: TNumber() }) },
        },
        events: {},
    } satisfies WebappSocketProtocol;
    ```

5. Give every request a handler in the domain, as `clicker-socket-app.ts` does. TypeScript refuses an app that misses a handler of its protocol:

    ```ts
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
    ```

6. Accept the socket in the route file of the domain:

    ```ts
    fastify.get("/socket", { websocket: true }, (socket, request) => {
        webappSockets.accept(socket, clickerSocketApp, request.log);
    });
    ```

    `routes/api/clicker/clicker.ts` is the reference. Call `accept` before any `await`: `@fastify/websocket` drops the messages that arrive before a handler listens.

7. Send an event to a user from any code of the domain with `webappSockets.publish(protocol, user._id, type, data)`.

A session only says who the user is. Every entry point checks its own guard, as a command does: the session of a banned user or of a user without the grant opens, and the socket refuses it.

## Sessions

**Problem.** A request of the page must name its user, and the only proof the page holds is `initData`. Sending it with every request works only until `auth_date` gets old, and the page can stay open longer. A JWT pair with a refresh token solves a problem this page does not have: Telegram signs the user in again on every launch.

**Idea.** The page exchanges `initData` for a random token once. The server keeps the token in Valkey with the id of the user and extends it on every use. `initData` is the login, and nothing else needs to be stored on the device.

**Data.**

```text
token                                             <telegramId>.<32 random bytes, base64url>
telegram:<telegramId>:webapp:session:<digest>     { "userId": "66f1c2…", "expiresAt": 1796150000000 }
```

`<digest>` is the SHA-256 of the token, so a dump of Valkey gives no token. The key lives for 1 h after its last use, `webappSessionIdleTtlMilliseconds`, and for at most 24 h after `open`, `webappSessionMaxAgeMilliseconds`. Init data is accepted for 24 h after `auth_date`, `webappInitDataMaxAgeMilliseconds`, and up to 60 s before it, for a clock that runs ahead.

**Walk-through.**

1. The page posts `{ bot, initData }`. `WebappSessions.open` reads the bot by its Telegram id from `BotsRegistry`, which gives the token.
2. `checkWebappInitData` parses the string, refuses a field that comes twice, compares `hash` in constant time, checks `auth_date` and reads `user`.
3. `UsersService.findOrCreateByTelegramId` finds or creates the user, on the same path as an update: a newcomer gets the ban of `users.autoBan`.
4. The service stores the session and answers with the token. The route answers `401` for every refusal, so the answer does not tell an unknown bot from a wrong signature.
5. A later call `find(token)` reads the Telegram id of the bot from the token, loads the session, the bot and the user, and extends the key. It returns the user document of that moment, so a grant, a ban or a language that changed after `open` counts at once.

**Edge cases.** Within 24 h the same init data opens more sessions: nothing marks it as used. A page whose session expired posts its init data again, and after 24 h the user has to open the page again. A session ends with its bot: a stopped bot and a bot that moved to another Telegram bot are not found by the Telegram id of the key. A token of one bot is never found under another, because the id of the bot is part of the key. The log line `Webapp init data rejected` names the reason: `malformed`, `signature`, `expired` or `noUser`. Never log init data or a token: until it expires, each of them signs the user in.

## Sockets

**Problem.** A socket has to name its user before it does anything, and a browser can send the token only in the URL, where the proxy logs it, or in a message. A phone that sleeps leaves its socket open on the server. A user who loses access keeps a socket that was opened before. The rate limit of the HTTP routes counts the request that opens a socket and nothing after it, so one open socket can send without a limit: 20 000 pings sent at once to a test server waited in the memory of the pod, 49 MB of them, while it answered 231 per second with four MongoDB reads each. A game needs more than a ping: a request with an answer, a message without one, and an event that the server starts, also for a socket that another pod holds.

**Idea.** Every message is `{ type, id, data }`. The transport owns the token, the heartbeat, the budget of messages, the access check and the order of the messages. A domain declares its requests and its events in a protocol and gives a handler for every request. An event for a user goes through one Valkey channel, and every pod delivers it to the sockets that it holds.

**Data.** JSON text messages, at most 16 KiB, `maxPayload` in `plugins/external/websocket.ts`:

```text
client   { "type": "auth", "id": 1, "data": { "token": "…" } }    server   { "type": "reply", "id": 1, "data": {} }
client   { "type": "ping", "id": 2, "data": {} }                   server   { "type": "reply", "id": 2, "data": { "time": 1796150000000 } }
client   { "type": "time", "id": 3, "data": {} }                   server   { "type": "reply", "id": 3, "data": { "time": 1796150000000 } }
server   { "type": "<event>", "data": { … } }

smart-assistant:<RESOURCE_NAME>:webapp:sockets    { "app": "clicker", "userId": "66f1c2…", "type": "<event>", "data": { … } }
```

`auth` and `ping` are the requests of the transport, `webappSocketTransport`, and `reply` is its answer to a request: a protocol with a request `auth` or `ping`, or with an event `reply`, is refused. `time` is a request of `clickerProtocol`. The last line is the channel and a message on it. The budget is `webappSocketMessageBudget`: 40 messages at once, and 20 more every second. The close codes are `webappSocketCloseCodes`:

| Code   | Meaning                                                                                                                       | What the client does                    |
| ------ | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `4400` | A message that is not valid: no JSON, a type or data that the protocol does not have, no `id` for a reply, or a second `auth` | Connects again                          |
| `4401` | No session for the token, a message before `auth`, or no `auth` within 5 s                                                    | Opens a new session, then connects      |
| `4403` | The guard refuses the user                                                                                                    | Stops and shows that there is no access |
| `4408` | No message for 60 s                                                                                                           | Connects again                          |
| `4429` | More messages than the budget                                                                                                 | Connects again                          |
| other  | The pod stops, the network fails, or a handler threw (`1011`)                                                                 | Connects again                          |

**Walk-through.**

1. The route calls `webappSockets.accept(socket, app, log)`. `WebappSocketConnection` starts the 5 s timer of the token.
2. The client sends `auth`. The connection calls `WebappSessions.find` and the guard of the app. It closes with `4401` or `4403`, or it answers, starts the 60 s idle timer, puts itself under the name of the protocol and the id of the user, and runs `open` of the app.
3. The client sends a request. The connection finds the type in the protocol, checks `data` against its schema, and when the last access check is 10 s old or older, `accessCheckMilliseconds`, finds the session and asks the guard again. It calls the handler with `data` and `{ user, send }`, and sends what the handler returns as `reply` with the `id` of the request, when the protocol gives the request a `reply`.
4. Code of the domain calls `webappSockets.publish(protocol, userId, type, data)`. Every pod of the resource hears the channel, takes its connections of that protocol and user, checks the access of each as in step 3 and sends the event.
5. On close, the log gets `Webapp socket closed` with the code, the user and the duration. After the messages that already wait, the connection is forgotten and `close` of the app runs.

**Edge cases.**

- A ban, a lost grant or a module that the bot turned off closes the socket on the first message or event that comes 10 s after the last check: with the 25 s ping of the page, within 25 s.
- A message over the budget closes the socket at once and is not queued, and the messages that arrive after the close are dropped.
- The messages of one socket and the events for it run one after another, so a request that comes while `auth` still reads MongoDB waits for it, and a reply never overtakes an earlier event.
- Only a message of the client starts the idle timer again. Events do not, so the socket of a page that died closes after 60 s while events still go to it.
- A check reads the session in Valkey and the bot and the user in MongoDB, and the guard reads the modules and the default grants of the bot: at least four MongoDB reads, at most once in 10 s per socket.
- `user` of a handler is the document of the last check, up to 10 s old.
- `open` and `close` of an app come in pairs and in that order. A socket that closes while its token is checked gets neither. One that closes while `open` still runs gets `close` after `open` has ended. One that loses its session or its access gets `close` like any other.
- A handler or an `open` that throws closes the socket with `1011` and logs `Webapp socket message failed`. A `close` that throws logs `Webapp socket close hook failed`.
- Nothing stores an event. A socket that is closed when the event is published misses it, and `publish` rejects when Valkey fails, so a page asks for its state after it connects again.
- The subscription is a second connection to Valkey: a connection that subscribes takes no other command. The channel carries the prefix of the resource in its name, so the previews on one Valkey do not hear each other.
- When a pod stops, `@fastify/websocket` closes its sockets in `preClose`, and the clients connect to another pod.
- `onResponse` does not run for a socket, so it has no `request completed` line and no sample in `http_request_duration_seconds`.

## The URL of a web app

`resolveWebappUrl(config, app, botTelegramId)` builds `https://<origin>/<app>/?bot=<telegramId>`. The origin is `DOMAIN` in production and `<RESOURCE_NAME>.<host of DOMAIN>` in a preview, the hosts that `deploy/templates/ingress.yaml` routes. `WEBAPP_URL` replaces the origin for local work, such as the URL of a tunnel to the Vite server.

## Files

| File                          | Owns                                                                               | Section                                       |
| ----------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------- |
| `webapp-init-data.ts`         | The check of init data and its hash                                                | [Sessions](#sessions)                         |
| `webapp-sessions.ts`          | Opening a session and finding its user                                             | [Sessions](#sessions)                         |
| `webapp-sockets.ts`           | Accepting a socket, the sockets of a user on this pod and the channel of events    | [Sockets](#sockets)                           |
| `webapp-socket-connection.ts` | One socket: the token, the requests, the events, the timers, the budget, the close | [Sockets](#sockets)                           |
| `webapp-url.ts`               | The URL of a web app in this environment                                           | [The URL of a web app](#the-url-of-a-web-app) |
