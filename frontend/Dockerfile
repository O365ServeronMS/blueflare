FROM node:26.13.1-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS builder
COPY . .
RUN npm run build && node scripts/precompress-static.mjs .next/static

FROM node:26.13.1-bookworm-slim AS runner
# Dockhand on the host keeps images with this label when it prunes unused images, so the
# :prev rollback image survives (backend/OPERATIONS.md#deploy-and-rollback).
LABEL dockhand.prune=false
ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
COPY --from=builder /app/src/server/cluster.mjs ./cluster.mjs
# Next mkdirs .next/cache at runtime (e.g. the /_next/image handler, even with images unoptimized);
# /app is root-owned, so without this every such request logs an EACCES unhandledRejection.
RUN mkdir -p .next/cache && chown node:node .next/cache
USER node
EXPOSE 3000
CMD ["node", "cluster.mjs"]
