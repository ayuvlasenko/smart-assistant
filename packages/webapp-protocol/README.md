# Webapp protocol

This package holds what a Mini App page and the server have to agree on: the body and the answer of the session request, the shape of a socket message, and the requests and events of every page. Both sides import the same TypeBox schemas, so a message has one definition and one type. The server side is in [Webapp](../../apps/server/src/plugins/app/webapp/README.md), and the page side in [Clicker](../../apps/clicker/README.md).

- [Constraints](#constraints)
- [Adding a message](#adding-a-message)
- [How each side loads the package](#how-each-side-loads-the-package)
- [Files](#files)

## Constraints

- `pnpm deploy`, which builds the production files of the server, copies of this package only what `files` of `package.json` names. With `files: ["dist"]` a deployed server has no `src`.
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

1. Add the schema to the protocol of the page. `auth`, `ping` and `reply` belong to the transport, `webappSocketTransport`; both sides refuse a protocol that uses one.
2. Add the handler of a request on the server. TypeScript refuses the app of the page until every request has one.
3. Use it on the page. The types of `request`, `send` and `on` come from the protocol.

Import every TypeBox builder by its name, such as `Object as TObject`, and never `Type`: `no-restricted-imports` in `eslint.config.js` refuses it, because of the second constraint.

## How each side loads the package

**Problem.** The server runs compiled JavaScript in production, and a deploy copies only `dist` of this package. In development the server, the tests and Vite should read the source, so a change of a schema needs no build and no watcher.

**Idea.** Every entry of `exports` has two targets. The default one is the TypeScript source. The condition `compiled` names the compiled file, and only the server image sets it.

**Data.**

```json
"exports": {
    "./clicker-protocol": {
        "compiled": "./dist/clicker-protocol.js",
        "default": "./src/clicker-protocol.ts"
    }
}
```

**Walk-through.**

1. `pnpm install` links the package into `node_modules` of `apps/server` and of `apps/clicker`.
2. In development Node, `tsx`, `tsc` and Vite take `default`: Node strips the types of the source, and the others compile it.
3. `server.dockerfile` runs `pnpm --filter webapp-protocol build` before `pnpm --filter server deploy`, so the deployed files hold `dist`.
4. The image sets `NODE_OPTIONS=--conditions=compiled`, and Node takes the compiled file.

**Edge cases.**

- A server image without `NODE_OPTIONS=--conditions=compiled` fails at its start with `ERR_MODULE_NOT_FOUND`: `default` names a file that the deploy did not copy.
- A new file needs its own entry in `exports`, with both targets.
- A file of this package imports another one only as a type, `import type … from "./webapp-socket-protocol.js"`: Node does not map `.js` to `.ts` when it reads the source, and a type import is gone by then.
- `clicker.dockerfile` builds the page from the source, so it copies the package and does not build it.

## Files

| File                             | Owns                                                                        | Section                                                             |
| -------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `src/webapp-socket-protocol.ts`  | The shape of a socket message, the transport, the close codes and the types | [Adding a message](#adding-a-message)                               |
| `src/webapp-session-protocol.ts` | The body and the answer of `POST /api/webapp/session`                       | [Adding a message](#adding-a-message)                               |
| `src/clicker-protocol.ts`        | The requests and events of the clicker page                                 | [Adding a message](#adding-a-message)                               |
| `package.json`                   | The entries of the package and their two targets                            | [How each side loads the package](#how-each-side-loads-the-package) |
