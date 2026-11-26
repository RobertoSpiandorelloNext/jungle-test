# syntax=docker/dockerfile:1.7
ARG BUN_VERSION=1.4.5

# Production dependencies only (Bun runs TypeScript directly: no build step).
FROM oven/bun:${BUN_VERSION}-alpine AS deps
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:${BUN_VERSION}-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps --chown=bun:bun /app/node_modules ./node_modules
# Bun reads ./tsconfig.json from the working directory (decorator metadata depends on it).
COPY --chown=bun:bun package.json bun.lock bunfig.toml tsconfig.json ./
COPY --chown=bun:bun src ./src
USER bun
EXPOSE 3000
# Exec form: Bun is the process that receives SIGTERM (compose also sets `init: true`).
CMD ["bun", "run", "src/main.ts"]
