#syntax:docker/dockerfile:1

FROM node:26-alpine AS build

WORKDIR /base

COPY .npmrc package.json ./

RUN npm install -g "$(node -p 'require("./package.json").packageManager')" \
    && chown node:node /base

USER node

COPY --chown=node:node pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --chown=node:node apps/clicker/package.json ./apps/clicker/
COPY --chown=node:node apps/server/package.json ./apps/server/
COPY --chown=node:node packages/webapp-protocol/package.json ./packages/webapp-protocol/

RUN pnpm install --frozen-lockfile --filter clicker...

COPY --chown=node:node packages/webapp-protocol ./packages/webapp-protocol
COPY --chown=node:node apps/clicker ./apps/clicker

RUN pnpm --filter "clicker..." build

FROM ghcr.io/static-web-server/static-web-server:2-alpine AS app

COPY --from=build /base/apps/clicker/dist /home/sws/www/clicker
COPY apps/clicker/sws.toml /home/sws/sws.toml

EXPOSE 8080
