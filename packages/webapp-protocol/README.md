# Webapp protocol

This package holds what a Mini App page and the server have to agree on: the body and the answer of the session request, the shape of a socket message, and the requests and events of every page. Both sides import the same TypeBox schemas, so a message has one definition and one type. The server side is in [Webapp](../../apps/server/src/plugins/app/webapp/README.md), and the page side in [Clicker](../../apps/clicker/README.md).

- [Constraints](#constraints)
- [Adding a message](#adding-a-message)
- [How each side loads the package](#how-each-side-loads-the-package)
- [Files](#files)

## Constraints

- Node strips the types of a TypeScript file only outside `node_modules`: its [documentation](https://nodejs.org/api/typescript.html) says that it "refuses to handle TypeScript files inside folders under a `node_modules` path". `pnpm deploy`, which builds the production files of the server, copies this package into `node_modules`.
- A bundler puts into a page everything that an imported object refers to. Measured with Vite 8 on the clicker page, which was 10.70 kB gzip without a check: one check written with `Type` and `Value` of TypeBox gave 24.46 kB, and two checks written with builders and `Check` imported by name gave 14.99 kB.

## Adding a message

A protocol is an object with the name of the page, its requests and its events:

```ts
export const clickerProtocol = {
    name: "clicker",
    requests: {
        time: { data: TObject({}), reply: TObject({ time: TNumber() }) },
    },
    events: {},
} satisfies WebappSocketProtocol;
```

- A request with `reply` is a question of the page: the server answers every one. The page sends it with `socket.request(type, data)`.
- A request without `reply` is a message of the page that gets no answer. The page sends it with `socket.send(type, data)`.
- An event is a message that the server starts. The server sends it with `send` of a handler or with `webappSockets.publish`, and the page hears it with `socket.on(type, listener)`.

1. Add the schema to the protocol of the page. The transport, `webappSocketTransport`, owns the requests `auth` and `ping` and answers with `reply`; both sides refuse a protocol with a request `auth` or `ping`, or with an event `reply`.
2. Add the handler of a request on the server. TypeScript refuses the app of the page until every request has one.
3. Use it on the page. The types of `request`, `send` and `on` come from the protocol.

Import every TypeBox builder by its name, such as `Object as TObject`, and never `Type`: `no-restricted-imports` in `eslint.config.js` refuses it, because of the second constraint.

## How each side loads the package

**Problem.** The server runs compiled JavaScript with plain `node`, and Node refuses to strip the types of a file under `node_modules`, where a deploy puts this package. So the package has to give JavaScript, while an editor and a type check should not wait for a build.

**Idea.** The package compiles itself with `tsc` into `dist`. Every entry of `exports` gives the types from the source and the code from `dist`, so nothing sets a flag or a condition, in development or in production.

**Data.**

```json
"exports": {
    "./clicker-protocol": {
        "types": "./src/clicker-protocol.ts",
        "default": "./dist/clicker-protocol.js"
    }
}
```

**Walk-through.**

1. `pnpm install` links the package into `node_modules` of `apps/server` and of `apps/clicker`.
2. `tsc` and ESLint take `types`, so a type check and a lint need no build.
3. Node, `tsx` and Vite take `default`, so `dist` has to be there before code runs. `tasks` of `pnpm-workspace.yaml` says that `test`, `dev` and `start` of a project come after `build` of its workspace dependencies, and pnpm orders `build` that way by itself. So `pnpm test` builds the package once and then runs the tests of the server and of the page side by side.
4. A command for one app has to select the package too, with three dots: `pnpm --filter "server..." test`. The root scripts `test:server`, `test:clicker`, `dev:server` and `dev:clicker` do that.
5. `dev` of the server keeps `tsc --watch` on the package, its script `watch`, next to its own watcher.
6. Both Dockerfiles build with `pnpm --filter "<app>..." build`. `pnpm deploy` then copies `dist`, which `files` of `package.json` names.

**Edge cases.**

- `dist` is as new as its last build. A command that does not select the package builds nothing: `pnpm --filter server test` without the dots, or one test file through `node --test`. It reads the `dist` that is there, so after a change of a schema the test checks the old schema while the types show the new one. Run `pnpm --filter webapp-protocol build` first, or use a root script.
- Without `dist` a run of Node fails with `ERR_MODULE_NOT_FOUND`: `dist` is not in git.
- A task of the graph runs once in a command, so the tests of two apps never build the package at the same time.
- `pnpm dev:clicker` builds the package once and starts no watcher. Run `pnpm --filter webapp-protocol watch` beside it, or `pnpm dev:server`, to see a change of a schema on the page.
- A new file needs its own entry in `exports`, with both targets.

## Files

| File                             | Owns                                                                        | Section                                                             |
| -------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `src/webapp-socket-protocol.ts`  | The shape of a socket message, the transport, the close codes and the types | [Adding a message](#adding-a-message)                               |
| `src/webapp-session-protocol.ts` | The body and the answer of `POST /api/webapp/session`                       | [Adding a message](#adding-a-message)                               |
| `src/clicker-protocol.ts`        | The requests and events of the clicker page                                 | [Adding a message](#adding-a-message)                               |
| `package.json`                   | The entries of the package, each with its types and its compiled file       | [How each side loads the package](#how-each-side-loads-the-package) |
| `../../pnpm-workspace.yaml`      | `tasks`: which scripts wait for the build of the package                    | [How each side loads the package](#how-each-side-loads-the-package) |
