#syntax:docker/dockerfile:1

FROM node:26-alpine AS base

RUN apk add --no-cache bash

WORKDIR /base

COPY .npmrc package.json ./

RUN npm install -g "$(node -p 'require("./package.json").packageManager')" \
    && chown node:node /base

USER node

COPY --chown=node:node pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --chown=node:node apps/clicker/package.json ./apps/clicker/
COPY --chown=node:node apps/server/package.json ./apps/server/
COPY --chown=node:node packages/webapp-protocol/package.json ./packages/webapp-protocol/

RUN pnpm install --frozen-lockfile --filter server...

COPY --chown=node:node packages/webapp-protocol ./packages/webapp-protocol
COPY --chown=node:node apps/server ./apps/server

FROM base AS build

RUN pnpm --filter webapp-protocol build \
    && pnpm --filter server build \
    && pnpm --filter server deploy --prod /base/deploy

FROM node:26-alpine AS app

RUN apk add --no-cache bash

USER node

WORKDIR /app

ENV NODE_OPTIONS=--conditions=compiled

COPY --chown=node:node --from=build /base/deploy ./

CMD ["node", "--enable-source-maps", "/app/dist/server.js"]
