FROM node:26.15.1-trixie-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

FROM deps AS builder
COPY . .
RUN npm run build && node scripts/precompress-static.mjs .next/static

# Runtime: debian slim plus the node binary (no npm/npx/corepack), laid out like
# backend/Dockerfile's runtime so the two images share their base layers.
FROM debian:trixie-slim AS runner
# Dockhand on the host keeps images with this label when it prunes unused images, so the
# :prev rollback image survives (backend/OPERATIONS.md#deploy-and-rollback).
LABEL dockhand.prune=false
# libatomic1 is the one package node:*-slim adds to debian:*-slim (node links it); uid/gid 1000
# is the `node` user of the official image.
RUN apt-get update \
  && apt-get install -y --no-install-recommends libatomic1 \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 1000 node \
  && useradd --uid 1000 --gid node --shell /bin/bash --create-home node
COPY --from=deps /usr/local/bin/node /usr/local/bin/node

ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0
WORKDIR /app
# --chmod: world-readable whatever mode the working tree has (see backend/Dockerfile).
COPY --from=builder --chmod=u=rwX,go=rX /app/.next/standalone ./
COPY --from=builder --chmod=u=rwX,go=rX /app/.next/static ./.next/static
COPY --from=builder --chmod=u=rwX,go=rX /app/public ./public
COPY --from=builder --chmod=u=rwX,go=rX /app/src/server/cluster.mjs ./cluster.mjs
# Next mkdirs .next/cache at runtime (e.g. the /_next/image handler, even with images unoptimized);
# /app is root-owned, so without this every such request logs an EACCES unhandledRejection.
RUN mkdir -p .next/cache && chown node:node .next/cache
USER node
EXPOSE 3000
CMD ["node", "cluster.mjs"]

# Last, after every RUN, so a new rev changes no layer. scripts/deploy.sh passes the git rev;
# scripts/rollback.sh reads it to record which code runs after a rollback.
ARG BLUEFLARE_REV=unknown
LABEL org.opencontainers.image.revision=$BLUEFLARE_REV
