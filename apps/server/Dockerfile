# Build context is the repo ROOT (see docker-compose.yml).
FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
RUN corepack enable

# Workspace manifests first for layer caching.
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/protocol/package.json ./packages/protocol/
COPY packages/engine/package.json ./packages/engine/
COPY apps/server/package.json ./apps/server/

RUN pnpm install --frozen-lockfile --filter @felt/server...

# Source.
COPY packages ./packages
COPY apps/server ./apps/server

WORKDIR /app/apps/server
EXPOSE 3000
# Phase 0 runs TypeScript directly via tsx; a compiled build can replace this later.
CMD ["pnpm", "start"]
