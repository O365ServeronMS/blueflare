FROM node:26.13.1-bookworm-slim
# Dockhand on the host keeps images with this label when it prunes unused images, so the
# :prev rollback image survives (backend/OPERATIONS.md#deploy-and-rollback).
LABEL dockhand.prune=false

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY migrations ./migrations
COPY src ./src

RUN mkdir -p /data/images && chown -R node:node /app /data/images
USER node

EXPOSE 3200
CMD ["node", "src/server.js"]
