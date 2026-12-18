# The official node image is the build stage only: npm, npx, corepack and the C headers stay
# behind. The runtime is debian slim plus the node binary, laid out like frontend/Dockerfile's
# runner so the two images share their base layers.
FROM node:26.15.1-trixie-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev

FROM debian:trixie-slim
# Dockhand on the host keeps images with this label when it prunes unused images, so the
# :prev rollback image survives (backend/OPERATIONS.md#deploy-and-rollback).
LABEL dockhand.prune=false
# libatomic1 is the one package node:*-slim adds to debian:*-slim (node links it); uid/gid 1000
# is the `node` user of the official image, which image-cache-init chowns /data/images to.
RUN apt-get update \
  && apt-get install -y --no-install-recommends libatomic1 \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 1000 node \
  && useradd --uid 1000 --gid node --shell /bin/bash --create-home node
COPY --from=deps /usr/local/bin/node /usr/local/bin/node

ENV NODE_ENV=production
WORKDIR /app

# /app stays root-owned and read-only to `node`: the service writes only to /data/images.
# --chmod makes every file world-readable whatever mode the working tree has (a 0600 source
# file once kept api from booting, 2026-12-18); the build context is the host checkout.
COPY --from=deps --chmod=u=rwX,go=rX /app/node_modules ./node_modules
COPY --chmod=u=rwX,go=rX package.json package-lock.json ./
COPY --chmod=u=rwX,go=rX migrations ./migrations
COPY --chmod=u=rwX,go=rX src ./src

RUN mkdir -p /data/images && chown node:node /data/images
USER node

EXPOSE 3200
CMD ["node", "src/server.js"]

# Last, after every RUN, so a new rev changes no layer. scripts/deploy.sh passes the git rev;
# scripts/rollback.sh reads it to record which code runs after a rollback.
ARG BLUEFLARE_REV=unknown
LABEL org.opencontainers.image.revision=$BLUEFLARE_REV
