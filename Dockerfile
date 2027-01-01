# The Metermark server: dashboard, API, MCP and classification. docs/self-hosting.md explains how to run it.
FROM oven/bun:1.3 AS bun

FROM node:22-slim AS build
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
COPY packages/core/package.json packages/core/
COPY site/package.json site/
RUN bun install --frozen-lockfile
COPY tsconfig.json ./
COPY packages packages
COPY site site
ENV NEXT_TELEMETRY_DISABLED=1
# No database here: migrations run when the container starts.
RUN bun run --cwd site build && rm -rf site/.next/cache

FROM node:22-slim
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
COPY packages/core/package.json packages/core/
COPY site/package.json site/
RUN bun install --frozen-lockfile --production && rm -rf /root/.bun
COPY --from=build /app/packages packages
COPY --from=build --chown=node:node /app/site site
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
USER node
WORKDIR /app/site
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=6 \
  CMD node -e "fetch('http://127.0.0.1:3000/auth/login').then(r=>process.exit(r.status<500?0:1),()=>process.exit(1))"
CMD ["sh", "-c", "bun run db/migrate.ts && exec node_modules/.bin/next start -H 0.0.0.0 -p 3000"]
