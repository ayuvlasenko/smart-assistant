# AGENTS.md

## Commands

Run all commands from the project root:

```bash
pnpm dev:server                 # Compile the server and webapp-protocol in watch mode and restart dist/server.js on every change
pnpm --filter server build      # Compile TypeScript only
pnpm --filter server typecheck  # Run full TypeScript checks, including tests and fixtures
pnpm dev:clicker                # Serve the clicker page with Vite; /api goes to the local server
pnpm typecheck                  # Run the TypeScript checks of every workspace
pnpm test                       # Run all tests: root scripts and every workspace
pnpm test:server                # Run server tests
pnpm test:clicker               # Run the tests of the clicker page
pnpm lint                       # Run the lint checks of CI: Markdown, Prettier and ESLint
pnpm --filter server lint       # Run ESLint for backend
pnpm format                     # Format Markdown, root scripts and all workspaces
pnpm --filter server format     # Run ESLint fix + Prettier for backend
pnpm --filter <workspace> add <package>
```

Run a single test file:

```bash
pnpm --filter server exec node --import tsx --import ./src/test/load-test-env.ts --test src/path/to/file.test.ts
```

This command builds nothing. After a change in `packages/webapp-protocol`, run `pnpm --filter webapp-protocol build` first: the test reads the compiled package, and the types do not show that it is old.

Manage MongoDB migrations with `pnpm --filter server migrate:create|migrate:up|migrate:down|migrate:status`, and read `apps/server/migrations/README.md` before you write one. Write a migration that the old code survives, or say in the commit message what the old code does meanwhile: the old pods and the other previews work with the migrated data until they are replaced. Change `lockTtl` in `apps/server/migrate-mongo-config.js` and `migration.activeDeadlineSeconds` in `deploy/migration/values.yaml` together.

Before a commit, run `pnpm format`, then `pnpm typecheck`, `pnpm lint` and `pnpm test`; CI runs the same three checks. Lint does not replace typecheck: `build` of the server excludes tests and `src/test/`, and `build` of the clicker checks no types.

Write commit messages in English as Conventional Commits: `feat:`, `fix:`, `refactor:`, `docs:`, `chore:`.

After the first push of a pull request, wait for the CI `deploy` job with `gh pr checks <number> --watch`, then run `curl -sS --fail-with-body -X POST https://pr-<number>.smart-assistant.bambom.org/api/telegram/webhook/refresh`; a `502` lists the bots that failed. CI skips a draft pull request, so its preview appears only after the pull request is marked ready for review. Preview pods share one dev database with its bots and their tokens, so a bot answers only the preview whose webhooks were refreshed last; the refresh takes every bot of the database. A later push redeploys the same preview and keeps its webhooks; refresh again only when another preview took the bots. Never add a production bot token to a preview: the refresh would take the production bot.

## Documentation

- Before you change a domain, read its `README.md` if it has one.
- `apps/clicker/README.md`: the page of the clicker Mini App, its reconnect and how it is served.
- `apps/server/migrations/README.md`: how a migration runs in CI and in the tests.
- `packages/webapp-protocol/README.md`: the messages that a page and the server share, and how each side loads the package.
- `docs/backlog/`: known problems that are not being fixed now, one file per item.

Keep a README in line with the code you change. A README explains how a mechanism works and why; this file keeps only the rules. Follow the `write-docs` skill in `.agents/skills/` when you write or restructure documentation.

Call something a constraint only when an external system or a measurement sets it, and name the source. A property of our own code is a choice: write what was chosen and what it costs, never that other code must follow from it.

## Architecture

- The Telegram bot uses `@grammyjs/types` for types and plain `fetch` for Bot API calls. Do not add a bot framework or any other Telegram library; the update routing and scenes are implemented in the project.
- The bot works in private chats only. Do not add group-specific behavior such as reply targets or forum topics.
- Services are classes registered as Fastify decorators through `fastify-plugin` with explicit `dependencies`. Read them with `fastify.getDecorator<T>()`, and read the config with `fastify.getDecorator<Env>("config")`. Use module augmentation only for third-party plugin types, never for app-owned decorators.
- A route file under `routes/api/` matches its parent directory name, such as `telegram/telegram.ts` for the prefix `/api/telegram`.
- Let one domain react to another through `eventEmitter` and the event interface of `<domain>-events.ts`. Do not keep a list of callbacks or add a `subscribe` method of your own.
- Emit an event that its listeners handle inside a transaction with `emitSerial`, and put `tx` into its payload. `emit` runs the listeners at once and wraps their errors in an `AggregateError`, so a write conflict in a listener would no longer repeat the transaction.
- Count everything that an owner earns, spends or collects through `LedgerService`; read `plugins/app/ledger/README.md` first.

### Project structure

- Each domain lives in `plugins/app/<domain>/` with its services, repositories, entities, schemas, scenes, steps and tests. Keep exactly one level: no subdirectories inside a domain and no `index.ts`.
- A service or repository file exports its class and registers it as a plugin with `export default fp(...)`. Only plugin files use `export default`; every other file uses named exports, because autoload loads any default-exported plugin.
- Code that several domains share and that is not a domain itself stays at the top level of `plugins/app/`. `routes/` holds HTTP routes only.
- The env schema and its `Env` type stay in `src/env.ts`. Every other schema, and the types built from it, lives in the file of the abstraction whose data it describes: the state, screens and button values of a scene in its scene file, the result of a service method in the service file. Other files import it from there.

### Repositories

- A repository owns one unit of consistency, not one collection: collections that never change apart share a repository.
- A repository never reads the clock. Every method that writes takes `now` from its service, so one action puts one time into every document it changes.
- Every entity extends `BaseEntity`. Take the stamp of a new document from `createdStamp`, wrap an update in `withUpdateStamp`, and end a pipeline update with `updateStampStage`, all from `src/entity.ts`. Never write `version`, `createdAt` or `updatedAt` by hand: an update without the stamp passes the types and the tests.
- Call the driver directly. Do not add a base repository class or a wrapper over `Collection`.
- Run writes that must land together in `transactions.run(name, callback)`, and pass its `tx` as the last argument to every repository and service call inside. A call without `tx` writes outside the transaction, and a test of that one call does not show it.
- The callback of `transactions.run` runs again on a write conflict. Call nothing outside MongoDB in it: hand an event, a message or a metric to `tx.afterCommit`, which runs it once after the commit.
- Let an error leave the callback of `transactions.run`. A caught error commits the writes that the failed call made before it; catch one only when the README of its domain says that it is thrown before any write, as `LedgerInsufficientFundsError` is.

### Files

- Name a file and a directory in kebab case, after the main export of the file, with the domain prefix, so every file name is unique: `users-repository.ts` (`UsersRepository`), `user-entity.ts`, `poker-room-scene.ts` (`createPokerRoomScene`), `invite-form-screen.ts`. A test is `<file>.test.ts` next to the file.
- A file holds one abstraction: its main export, the types of its own public API, and private helpers. A type, schema, constant or function that describes another abstraction's data lives in that abstraction's file.
- Split a file by abstraction, never by kind of code, and add no `utils/` or `types/` folder. Only `<domain>-errors.ts`, `<domain>-events.ts` (one interface that maps every event name of the domain to its payload) and `<domain>-locales.ts` collect one kind of code for a domain. Keep small functions of one topic together in one file, such as the parsers of typed input. `local/file-layout` in `apps/server/eslint-rules/` flags a file named after a kind of code, such as `*-types.ts`, and the order of the code inside a file; `telegram-router.ts` is the reference. It reports a warning, and `pnpm lint` fails on any warning, `--max-warnings 0`.
- Throw a class from `<domain>-errors.ts` when code catches the error by type or reads its fields, such as `TelegramApiError`. Throw a plain `Error` for a bug or a wrong configuration that only stops the start or the update.

### Bot code

Read `plugins/app/telegram/README.md` before you write bot code. These rules break the bot silently when you miss them:

- Build every interaction that keeps state between updates as a scene. Keep business data in its domain repository; a scene keeps only the user's view of it, such as an id or a page.
- Call the domain and check the data before you change `scene.state`: a failed handler keeps the changes it made before the error.
- Create every inline button with `scene.button`, `scene.screenButton`, `scene.backButton` or `input.button`. Never write `callback_data` by hand.
- Lay out every keyboard by [Button layout](apps/server/src/plugins/app/telegram/README.md#button-layout): navigation row last with `‹ Back` on the left, at most two buttons in a row, values in the text and not on the buttons.
- Show every message of a scene through a screen in `screens`, and move between screens with `scene.push`, `replace`, `back` and `reset`. Keep the fields of one screen, such as an id or a page, in its params; `scene.state` keeps only what outlives a screen, such as a draft. Never keep a message id or the current screen in the state. See [Screens and messages](apps/server/src/plugins/app/telegram/README.md#screens-and-messages).
- Ask for a destructive action with `confirm: true` on its button. Never build the two presses with a flag in the state: the engine cancels a pending confirmation on every other press and move.
- Check the `false` that `sceneEngine.start` and `scene.handOver` return: a blocking scene refuses other scenes.
- Never write to the session of another user. Emit a domain event and call `telegramChats.publish` or `telegramChats.deliver`.
- Start every Valkey key that holds data of a user or a chat with the Telegram id of the bot, `telegram:<telegramId>:…`, from `bot.telegramId`: Telegram ids, chat ids and update ids repeat across bots, and the tests run one bot. Never use the internal `botId` there: it stays when the bot moves to another Telegram bot, and the state of the old one must not follow. See [Bots and webhooks](apps/server/src/plugins/app/telegram/README.md#bots-and-webhooks).
- Build a deep link URL with `telegramBotService.resolveDeepLinkUrl`, or with `buildTelegramDeepLinkUrl` when the username of the bot is stored, never by hand.
- When you add a Bot API method that sends, edits or deletes a message, add it to `telegramRateLimits` in `telegram-rate-limits.ts`. A method without a line has no rate limit. See [Rate limits](apps/server/src/plugins/app/telegram/README.md#rate-limits).
- Never provoke a `429` on a deployed bot to measure a limit of Telegram: the limiter then pauses every bucket of the method, and the bot stops for all its users. Measure from a local script with the token of the preview bot.
- Send every user-facing text through `ctx.t`. Never log message text, callback data or tokens: `/start <token>` arrives as message text.
- Take the language of a user from `languageOf(user)`, never from `user.languageCode`: a user picks a language in `/settings`. After a handler changes the user of the update, such as the grants or a setting, pass the stored document to `ctx.refreshUser`.
- Log a change of business state once, at `info`, with a fixed message and the ids of what changed as fields. In a handler, log through `ctx.log`: its lines carry `botId`, `updateId` and `userId`. Put an error under `err`. Put a secret only under a key that ends with a secret word, such as `token` or `password`: the logger hides nothing else but a bot token inside a string, see `logger-value-walk.ts`. Put only ids into `log.child({ … })`: pino writes its bindings as they are.
- Name a command in snake case, such as `new_invite`.
- Register the access section of a feature domain as a module, `access.register(section, { subjects })`, so a bot can turn it off; a section without it is on in every bot. See [Modules](apps/server/src/plugins/app/access/README.md#modules).
- Declare the access subjects of a domain next to its entity and take a typed view with `accessService.subjects<M>()`; do not augment a shared interface with `declare module`. Put a `guard` on every entry point, read lists through `access.accessibleBy` in the query, and check every write in the service with `access.assert` on the loaded document wrapped in `subject(name, document)`, never on the subject name. `plugins/app/access/README.md` explains why.

### Web apps

Read `plugins/app/webapp/README.md` before you add a route or a socket for a Mini App page.

- Put the guard of the domain on every route and socket of a page: a session only names the user. A banned user and a user without the grant get a session too.
- Accept a socket with `webappSockets.accept` before any `await` in the handler, and send its token as the first message, never in the URL.
- Declare every message of a page in `packages/webapp-protocol`, and handle a request in `requests` of the `WebappSocketApp` of its domain. Never read the messages of a socket in a route: the transport counts the budget, checks the access and keeps the order there.
- In `packages/webapp-protocol` and `apps/clicker`, import a TypeBox builder and `Check` by name. `no-restricted-imports` refuses `Type` and `Value` there: they put every function of TypeBox into the bundle of a page.
- Never log init data or a session token: each signs the user in until it expires.
- Build the URL of a page with `resolveWebappUrl`, never by hand: the origin differs between production, a preview and local work.

## Rules

- Recommend the design that is right for the architecture, not the one that is cheapest to build. State the cost as a fact for the decision, never as the reason for it; mention a cheaper workaround only as a trade-off.
- Use only TypeScript syntax that Node type stripping can erase: declare class fields and assign them in the constructor instead of parameter properties, and avoid `enum` and `namespace`. `erasableSyntaxOnly` in `apps/server/tsconfig.json` enforces it.
- A constructor takes each dependency as its own parameter and assigns it to a field; do not wrap the dependencies in one `<Class>Dependencies` object.
- Prefer `interface` over `type` for object shapes; use `type` for unions, intersections, mapped types and other cases where `interface` does not fit.
- Avoid redundancy in method names: `BotsRegistry.find()`, not `BotsRegistry.findBot()`.
- Write comments and other text in the code in English.

### Tests

- Prefer tests that assert observable behavior through public boundaries (routes, plugins, services, real log output) over implementation details such as private state, cache internals, manually constructed AsyncLocalStorage stores, or call order.
- Test request-scoped Fastify behavior with real Fastify plugins, `app.inject`, and real request and log output instead of manually created request context stores.
- Keep test setup direct. When a test needs custom lifecycle choreography such as deferred hooks, manual cleanup ordering, or fake framework context, look for a simpler behavior boundary or a small explicit test helper.
- Do not remove meaningful behavior coverage while you simplify tests; keep behavior assertions such as nested logger child bindings even when you drop implementation-specific assertions.
- A shared test helper collects or exposes real observable output; it does not duplicate framework behavior with hidden one-off mocks.
- A test never writes to the database that `DATABASE_URL` names: locally it is your dev database, and CI takes it from the secret `TEST_DATABASE_URL`, which other runs share. Build the app through `buildTestApp` or `buildTelegramBotServiceTestApp`, which give it a database of its own.
- Create a test database through `useTestMongo` in a test file, or through `buildTestApp`: both use `buildTestMongo`, which runs every migration, so the database has the indexes of production. A database made any other way has no index, and a test of a unique constraint passes there without the constraint. `useTestMongo` empties every collection before each test; do not add a `beforeEach` that empties a hand-picked list.
- When a domain stores data of a bot, add a test where a user of a second bot does not find it, such as `doesn't find the invite of another bot` in `invites-service.test.ts`. A query that skips `access.accessibleBy` filters by `botId` itself, and the tests of one bot pass without that filter.

## Infrastructure

- Keep the pnpm version in `mise.toml` and in `packageManager` in sync. Put pnpm settings in `pnpm-workspace.yaml`; `.npmrc` keeps only the registry.
- `mise.toml` loads environment variables from the root `.env` file. `DATABASE_URL` and `VALKEY_URL` are there for local integration tests and feature work; use them when needed, but do not print secret values. The tests load `apps/server/.env.test` over them, so a variable in that file never comes from the root `.env`.
- Valkey must be 9.0 or newer, locally and in `TEST_VALKEY_URL` for CI: the Telegram session uses `HPEXPIRE`.
- MongoDB must be a replica set, locally and in `TEST_DATABASE_URL` for CI: a transaction of `transactions.run` fails on a standalone server.
- Production runs 2 to 4 pods; a preview runs one pod. Keep state that several updates share in Valkey or MongoDB, never in the memory of a pod: a preview does not show that mistake.
- Give a Valkey key a TTL, or delete it in code: production persists its data and never evicts a key. A preview does not show a key that stays forever: `valkey-dev` keeps its data in memory and evicts keys.
- Keep `skipOnError` of the HTTP rate limit, the `commandTimeout` of its own Valkey client and `rateLimit: false` of `/live`: the limit counts in Valkey. Without the first and the last a Valkey outage answers `500` on every route and fails the liveness probe of every pod, and without the timeout a Valkey that stops answering holds every counted request.
- Keep `cf-connecting-ip` as the first source of the client address in `client-address.ts`, and do not report it as a header that a client can forge: production is reachable only through the Cloudflare tunnel, and Cloudflare refuses a request that brings the header itself. On a preview the header is whatever the client sends: its host has no Cloudflare in front.
- The liveness probe reads `/live`, which calls nothing outside the process and skips `@fastify/under-pressure` through `pressureExemptConfig`. `/status` checks MongoDB and Valkey and serves the startup and readiness probes. Never point liveness at a check of an external system: an outage then restarts every pod at once and fixes nothing.
- Every resource prefixes its Valkey keys with `smart-assistant:<RESOURCE_NAME>:` through the `keyPrefix` option in `kv-valkey.ts`, so preview resources share `valkey-dev` safely. Code passes keys without the prefix; only `SCAN` patterns and the keys it returns carry the full key.
- `server.dockerfile` and `clicker.dockerfile` each copy the `package.json` of every workspace: pnpm refuses `--frozen-lockfile` when a project of the lockfile is missing. A new workspace needs a `COPY` line in both.
- Code reads `packages/webapp-protocol` from its `dist`, and the types come from its source. `tasks` in `pnpm-workspace.yaml` builds the package before `test`, `dev` and `start` of an app, but only in a command that selects the package: run an app through the root scripts, such as `pnpm test:server`, or with `--filter "server..."`. `pnpm --filter server test` without the dots builds nothing and reads the `dist` that is there.
- `apps/clicker/sws.toml` sets the `Content-Security-Policy` of the clicker page. A new origin for a script, an image, a font or a socket needs an entry there: the tests do not load the page, and the browser reports a blocked request only in its console.
- `ENVIRONMENT` (`production` | `preview`) is required. The chart sets `production` for `resourceName: main` and `preview` for every other resource; use `preview` in the root `.env` for local development.
- The `s3` client of `plugins/external/s3.ts` and the five `S3_*` variables of `src/env.ts` have no reader yet: they are kept for a planned feature. Do not remove them as dead code.
- `scripts/create-server-secret.js` writes the `server-secrets-*` secret, with the optional variables of its list when they are set. It replaces the whole secret and refuses to drop a key that the stored secret holds unless `--drop-missing` is passed. Keep `BOTS_ENCRYPTION_KEY` the same: a new or a missing key makes every stored bot token unreadable.
- The dashboard and the alert rules of the project live in the `infra` repository, under `monitoring/`. They read the metrics of the server by name and label, and their descriptions quote LogQL for its logs. When you rename a metric, a label, a log level or a quoted message, change them there too.
- `tsc` is TypeScript 7 from the `@typescript/native` alias. `typescript` resolves to `@typescript/typescript6`, because typescript-eslint needs the TypeScript 6 API until TypeScript 7.1.
