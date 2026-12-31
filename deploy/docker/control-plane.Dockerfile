# Tracking Harness 统一中控生产镜像（支持蓝绿双槽无缝升级与优雅排空）
# 作者: ding.shichen

FROM node:22-bookworm-slim AS base

ARG APT_MIRROR=""
ARG NPM_REGISTRY=""

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN if [ -n "$APT_MIRROR" ]; then \
      sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources 2>/dev/null || true; \
    fi \
 && corepack enable \
 && if [ -n "$NPM_REGISTRY" ]; then npm config set registry "$NPM_REGISTRY"; fi

FROM base AS builder
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends -o Acquire::Retries=5 \
    python3 make g++ git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/superagent-core/package.json packages/superagent-core/tsconfig.json ./packages/superagent-core/
COPY packages/protocol/package.json packages/protocol/tsconfig.json ./packages/protocol/
COPY packages/harness-core/package.json packages/harness-core/tsconfig.json ./packages/harness-core/
COPY packages/driver-local/package.json packages/driver-local/tsconfig.json ./packages/driver-local/
COPY packages/driver-sandbox/package.json packages/driver-sandbox/tsconfig.json ./packages/driver-sandbox/
COPY packages/browser-slot-agent/package.json packages/browser-slot-agent/tsconfig.json ./packages/browser-slot-agent/
COPY packages/harness-server/package.json packages/harness-server/tsconfig.json ./packages/harness-server/
COPY apps/control-plane/package.json apps/control-plane/tsconfig.json ./apps/control-plane/

RUN pnpm --filter @tracking-harness/control-plane... install --frozen-lockfile --ignore-scripts \
 && npm rebuild --prefix /app/node_modules/.pnpm better-sqlite3 2>/dev/null || true

COPY packages/superagent-core/src ./packages/superagent-core/src
COPY packages/protocol/src ./packages/protocol/src
COPY packages/harness-core/src ./packages/harness-core/src
COPY packages/driver-local/src ./packages/driver-local/src
COPY packages/driver-sandbox/src ./packages/driver-sandbox/src
COPY packages/browser-slot-agent/src ./packages/browser-slot-agent/src
COPY packages/harness-server/src ./packages/harness-server/src
COPY apps/control-plane/src ./apps/control-plane/src
COPY apps/control-plane/migrations ./apps/control-plane/migrations

RUN pnpm --filter @tracking-harness/superagent-core build \
 && pnpm --filter @tracking-harness/protocol build \
 && pnpm --filter @tracking-harness/harness-core build \
 && pnpm --filter @tracking-harness/driver-local build \
 && pnpm --filter @tracking-harness/driver-sandbox build \
 && pnpm --filter @tracking-harness/browser-slot-agent build \
 && pnpm --filter @tracking-harness/harness-server build \
 && pnpm --filter @tracking-harness/control-plane build

FROM node:22-bookworm-slim AS runtime

ARG APT_MIRROR=""

ENV NODE_ENV=production
ENV CONTROL_PLANE_HOST=0.0.0.0
ENV CONTROL_PLANE_PORT=17721
ENV CONTROL_PLANE_DB_MODE=postgres
ENV CONTROL_PLANE_DRAIN_TIMEOUT_MS=600000

RUN if [ -n "$APT_MIRROR" ] && [ -f /etc/apt/sources.list.d/debian.sources ]; then \
      sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources; \
    fi \
 && apt-get update && apt-get install -y --no-install-recommends -o Acquire::Retries=5 curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=builder /app /app

ARG BUILD_VERSION=dev
LABEL org.opencontainers.image.revision="$BUILD_VERSION"
ENV CONTROL_PLANE_BUILD_VERSION=$BUILD_VERSION

EXPOSE 17721

HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:17721/health/live >/dev/null || exit 1

CMD ["node", "/app/apps/control-plane/dist/bin/gateway.js"]
