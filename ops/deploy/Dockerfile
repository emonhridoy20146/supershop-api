# syntax=docker/dockerfile:1.7
# D-245: the API image (API, worker and the ops command line). Build from the workspace root,
# which holds api/ and shared/:
#
#   docker build -f api/ops/deploy/Dockerfile -t supershop-api:<release> .
#
# Dockerfile.dockerignore (next to this file) keeps node_modules, .env files, storage and
# the docs out of the build context.

FROM node:22-bookworm-slim AS build
ENV CI=true PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /src
COPY shared/ shared/
COPY api/package.json api/pnpm-lock.yaml api/pnpm-workspace.yaml api/
WORKDIR /src/api
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile
COPY api/ ./
RUN pnpm build \
  && pnpm prune --prod

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=root:root /src/api/package.json ./
COPY --from=build --chown=root:root /src/api/node_modules ./node_modules
COPY --from=build --chown=root:root /src/api/dist ./dist
COPY --from=build --chown=root:root /src/api/assets ./assets
# The code is read-only to the process; it runs unprivileged.
USER node
EXPOSE 4000
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.API_PORT||4000)+'/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# compose runs it with `init: true`, which forwards SIGTERM so the API drains its connections.
CMD ["node", "dist/server.js"]
