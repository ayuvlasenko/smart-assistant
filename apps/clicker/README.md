# Clicker

This directory is the page of the clicker Mini App: a Preact page that signs the user in with the init data of Telegram and keeps a WebSocket to the server. It has no game yet: it shows the state of the connection and a `Ping` button. The server side of the session and of the socket is in [Webapp](../server/src/plugins/app/webapp/README.md), and the messages that both sides share are in [Webapp protocol](../../packages/webapp-protocol/README.md).

- [Constraints](#constraints)
- [Running it](#running-it)
- [Launch](#launch)
- [Messages](#messages)
- [Reconnect](#reconnect)
- [Serving](#serving)
- [Files](#files)

## Constraints

- A Telegram client loads the page from an HTTPS URL and gives it `Telegram.WebApp` through `https://telegram.org/js/telegram-web-app.js`, which the [Mini Apps documentation](https://core.telegram.org/bots/webapps#initializing-mini-apps) puts before every other script. Outside Telegram `initData` is empty.
- The same documentation gives the page the events `activated` and `deactivated` when the user opens it again or minimizes it.
- Telegram Web opens the page in an iframe, so the page must allow `telegram.org` as a frame ancestor.

## Running it

```bash
pnpm dev:clicker                     # Vite on http://localhost:5173/clicker/, /api and its sockets go to localhost:3020
pnpm --filter "clicker..." build     # The static files of the page in apps/clicker/dist
pnpm test:clicker                    # The tests of the session and of the socket
```

Each of the three builds `packages/webapp-protocol` first, see [its README](../../packages/webapp-protocol/README.md#how-each-side-loads-the-package). In a browser the page only says to open it from the bot, because it has no init data. To open it in Telegram from a local server, put an HTTPS tunnel in front of Vite and set `WEBAPP_URL` in the root `.env` to the origin of the tunnel. `/play` of the server then sends a button with that origin. Vite answers `403` to a request whose `Host` it does not know, so `vite.config.ts` reads the same variable and puts its host into `server.allowedHosts`: start Vite with the variable in its environment, as `mise` gives it.

## Launch

1. `/play` of the bot, or its menu button, opens `https://<origin>/clicker/?bot=<telegramId>`.
2. `readClickerLaunch` takes the bot from the query and `initData` from `Telegram.WebApp`. Without one of them the page shows `Open the game from the bot in Telegram.`
3. `WebappSocket` posts the launch to `POST /api/webapp/session` through `openClickerSession` and keeps the token in memory. The request gives up after 8 s without an answer, `clickerSessionTimeoutMilliseconds`, and an answer that does not fit `webappSessionSchema` counts as a failed request. The page stores nothing on the device: Telegram gives init data again on every launch.

## Messages

`WebappSocket` in `src/webapp-socket.ts` takes a protocol of `packages/webapp-protocol` and gives the page its three kinds of messages, with the types of the protocol:

```ts
const socket = new WebappSocket({
    protocol: clickerProtocol,
    url,
    openSession,
    onStatus,
});

const { time } = await socket.request("time", {});
```

- `request(type, data)` sends a request that has a `reply` and resolves with the reply. It rejects when the socket is not ready, when no reply comes in 5 s, when the reply does not fit the schema of the protocol, and when the socket drops while it waits.
- `send(type, data)` sends a request without a `reply`. It returns `false` and sends nothing when the socket is not ready: the page keeps no queue of messages.
- `on(type, listener)` calls the listener for every event of that type and returns a function that removes it.

`Ping` of the screen is the request `time` of `clickerProtocol`: it shows the round trip and the clock of the server. The socket checks every message of the server against the protocol and ignores one that does not fit, so a page of an older build survives a message that a newer server sends.

## Reconnect

**Problem.** The socket of a page on a phone ends in ways that send no close event: the user minimizes the Mini App or switches to another application, and the system stops the timers and the network of the page; the network changes; a pod of the server stops. A page that waits for a close event then shows a connection that no longer exists. How long each Telegram client keeps a hidden page running was not measured.

**Idea.** The page trusts the socket only while the replies to its pings come. It pings on a timer, pings at once when the page comes back, and replaces a socket that does not answer without waiting for its close event.

**Data.** `webappSocketTimings`:

| Timing                    | Value | Meaning                                                   |
| ------------------------- | ----- | --------------------------------------------------------- |
| `connectMilliseconds`     | 8 s   | From the creation of a socket to the reply to its token   |
| `heartbeatMilliseconds`   | 25 s  | Between two pings of a ready socket                       |
| `replyMilliseconds`       | 5 s   | The wait for the reply to a request and to a timer ping   |
| `resumeReplyMilliseconds` | 1.5 s | The wait for the reply to the ping after the page is back |
| `firstRetryMilliseconds`  | 0.5 s | The first delay before a new connection; it doubles       |
| `maxRetryMilliseconds`    | 10 s  | The longest delay                                         |

The real delay is 50 to 100 % of the value, so the pages of a stopped pod do not come back in one moment. The server closes a socket that is silent for 60 s, so the 25 s ping also keeps the socket open.

**Walk-through.** The user minimizes the Mini App for ten minutes and opens it again.

1. The system stops the page. The server gets no ping and closes the socket with `4408` after 60 s.
2. The user comes back. `activated` of Telegram, `visibilitychange` or `online` calls `WebappSocket.resume`.
3. The socket still looks ready, so `resume` pings it and waits 1.5 s. No reply comes, and the page drops the socket and connects again at once.
4. The new socket sends the token that the page kept. The session lives for 1 h after its last use, so the server answers and the socket is ready. After more than an hour the session is gone: the server closes with `4401`, and the page opens a new session from the same init data and connects again.

**Edge cases.** The statuses are `connecting`, `ready`, `waiting`, `expired` and `forbidden`. `4403` ends with `forbidden`. A `400` or a `401` of the session request ends with `expired`: the bot of the URL or the init data is not valid, or init data is older than 24 h, and only a new launch gives a new one. Both stop the socket for good. Every other close, a failed session request and one that got no answer in time wait and try again. A socket that closes while a ping waits for its reply connects once: the ping fails with its socket and starts no connection of its own. A request of the page that waits then is rejected, and the page does not send it again. `resume` while the page waits for its next try connects at once. Every request and every ping takes its `id` from one counter, and a reply carries the `id` of its request. After a reconnect the page asks nothing about what it missed: there is no state to catch up on yet.

## Serving

**Problem.** The page is static files. They need a server that sets the cache and the security headers, and nothing else: no API, no secrets.

**Idea.** `clicker.dockerfile` builds the page with Vite and copies `dist` into an image of [Static Web Server](https://static-web-server.net/v2/). The ingress sends `/clicker` and `/clicker/…` to it, and `/api` to the server, on one host, so the page calls the API and the socket with relative URLs and needs no CORS.

**Data.** `sws.toml` is the whole configuration:

- The files live in `/home/sws/www/clicker`, so the server serves them under `/clicker/`, the `base` of `vite.config.ts`.
- Every answer has `Cache-Control: no-cache`; `/clicker/assets/**` has `public, max-age=300`. Vite puts a hash of the content into every name there, so a stored file is never stale.
- The `Content-Security-Policy` allows scripts from the page and from `telegram.org`, requests and sockets to the own origin, and `https://*.telegram.org` as a frame ancestor.
- `GET /health` serves the probes of the pod.

**Edge cases.** Static Web Server sets the headers of a rule by the path of the request, also on a `404`: a request for a missing file under `/clicker/assets/` on a preview answered `404` with the `Cache-Control` of that rule. During a rollout of production an old pod can get the request for a file of the new build. So the rule gives five minutes and not a year with `immutable`: a web view keeps such a `404` for at most five minutes, and a year would leave the page empty until the next release. After five minutes the browser asks with `If-Modified-Since` and gets `304`. A new origin for a script, an image, a font or a socket needs a new entry in the policy, and the browser reports a blocked request only in its console. `connect-src 'self'` covers the socket only in a browser that matches `wss:` of the own host against `'self'`; that was not checked in the web views of every Telegram client. `X-Frame-Options` is not set: it has no value for another origin, and `DENY` breaks Telegram Web. The pod runs as user `1000` with a read-only root file system, `clicker.runAsUser` in `deploy/values.yaml`: the image names its user `sws`, and the cluster accepts `runAsNonRoot` only with a number.

## Files

| File                                     | Owns                                                    | Section                 |
| ---------------------------------------- | ------------------------------------------------------- | ----------------------- |
| `index.html`, `src/main.tsx`             | The page and its start                                  | [Launch](#launch)       |
| `src/clicker-app.tsx`, `src/clicker.css` | The screen, its state and the events that resume        | [Reconnect](#reconnect) |
| `src/clicker-session.ts`                 | The launch of the page and the session request          | [Launch](#launch)       |
| `src/webapp-socket.ts`                   | The socket: the token, the messages and the reconnect   | [Messages](#messages)   |
| `src/telegram-web-app.ts`                | `Telegram.WebApp`, or nothing when the script is absent | [Launch](#launch)       |
| `sws.toml`, `../../clicker.dockerfile`   | The static server and its image                         | [Serving](#serving)     |
