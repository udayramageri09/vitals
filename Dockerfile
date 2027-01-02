# Four images: "migrate" applies the migrations and ends. "worker" and "api"
# keep running, and each has only the packages that it needs. "caddy" is the
# HTTPS proxy.
#   docker build --target migrate -t vitals-migrate .
#   docker build --target worker -t vitals-worker .
#   docker build --target api -t vitals-api .
#   docker build --target caddy -t vitals-caddy .
# .dockerignore decides which files can be copied at all.

# The same version as .nvmrc.
FROM node:26.15.1-slim AS base
WORKDIR /app
# npm ci needs the package.json of every workspace in the lockfile.
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY packages/alerts/package.json packages/alerts/
COPY packages/db/package.json packages/db/
COPY packages/probe/package.json packages/probe/


FROM base AS migrate
# Prisma looks for OpenSSL to choose its migration program.
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/*
# Before npm ci, because that also generates the Prisma client.
COPY packages/db/prisma.config.ts packages/db/
COPY packages/db/prisma packages/db/prisma
RUN --mount=type=cache,target=/root/.npm npm ci
# No check for a new Prisma version.
ENV CHECKPOINT_DISABLE=1
USER node
WORKDIR /app/packages/db
CMD ["/app/node_modules/.bin/prisma", "migrate", "deploy"]


FROM base AS worker
ENV NODE_ENV=production
# The lockfile marks the Prisma CLI as both dev and optional, so npm leaves it
# out only with both flags. No package that the worker or the API uses needs its
# install script.
RUN --mount=type=cache,target=/root/.npm \
  npm ci --workspace @vitals/worker --omit=dev --omit=optional --ignore-scripts
COPY packages/alerts/src packages/alerts/src
COPY packages/probe/src packages/probe/src
COPY packages/db/src packages/db/src
COPY --from=migrate /app/packages/db/src/generated packages/db/src/generated
COPY apps/worker/scripts apps/worker/scripts
COPY apps/worker/src apps/worker/src
# The files belong to root, so the worker can't change its own code.
USER node
CMD ["node", "apps/worker/src/index.ts"]


FROM base AS api
ENV NODE_ENV=production
RUN --mount=type=cache,target=/root/.npm \
  npm ci --workspace @vitals/api --omit=dev --omit=optional --ignore-scripts
COPY packages/probe/src packages/probe/src
COPY packages/db/src packages/db/src
COPY --from=migrate /app/packages/db/src/generated packages/db/src/generated
COPY apps/api/scripts apps/api/scripts
COPY apps/api/src apps/api/src
USER node
CMD ["node", "apps/api/src/index.ts"]


FROM caddy:2.11.9-alpine AS caddy
# The number of the user must stay the same, because it owns the certificates in
# the volume. A new volume gets the owner and the mode of this folder.
RUN adduser -D -H -u 1000 caddy \
  && chown caddy:caddy /data/caddy \
  && chmod 700 /data/caddy
COPY deploy/Caddyfile /etc/caddy/Caddyfile
USER caddy
# A mistake in the Caddyfile stops the build here, not Caddy on the server.
RUN --network=none caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
