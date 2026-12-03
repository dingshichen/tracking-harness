FROM node:22-bookworm-slim AS base

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable

FROM base AS builder
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/tsconfig.json ./packages/protocol/
COPY packages/harness-core/package.json packages/harness-core/tsconfig.json ./packages/harness-core/
COPY packages/driver-local/package.json packages/driver-local/tsconfig.json ./packages/driver-local/
COPY packages/driver-sandbox/package.json packages/driver-sandbox/tsconfig.json ./packages/driver-sandbox/
COPY packages/harness-server/package.json packages/harness-server/tsconfig.json ./packages/harness-server/

RUN pnpm --filter @tracking-harness/harness-server... install --no-frozen-lockfile

COPY packages/protocol/src ./packages/protocol/src
COPY packages/harness-core/src ./packages/harness-core/src
COPY packages/driver-local/src ./packages/driver-local/src
COPY packages/driver-sandbox/src ./packages/driver-sandbox/src
COPY packages/harness-server/src ./packages/harness-server/src

RUN pnpm --filter @tracking-harness/protocol build \
 && pnpm --filter @tracking-harness/harness-core build \
 && pnpm --filter @tracking-harness/driver-local build \
 && pnpm --filter @tracking-harness/driver-sandbox build \
 && pnpm --filter @tracking-harness/harness-server build

FROM node:22-bookworm-slim AS runtime

ARG SANDBOX_BUILD_VERSION=dev
LABEL org.opencontainers.image.revision="$SANDBOX_BUILD_VERSION"

ENV DEBIAN_FRONTEND=noninteractive
ENV DISPLAY=:99
ENV HARNESS_DRIVER_MODE=sandbox
ENV HARNESS_SERVER_HOST=0.0.0.0
ENV HARNESS_SERVER_PORT=14310
ENV SANDBOX_WORKSPACE_DIR=/workspace
ENV SANDBOX_DATA_DIR=/data
ENV SANDBOX_DB_PATH=/data/harness.db
ENV SANDBOX_VNC_WS_URL=ws://127.0.0.1:6080
ENV SANDBOX_BUILD_VERSION=$SANDBOX_BUILD_VERSION

RUN apt-get update && apt-get install -y --no-install-recommends \
    xvfb \
    openbox \
    x11vnc \
    websockify \
    novnc \
    supervisor \
    git \
    ripgrep \
    poppler-utils \
    curl \
    ca-certificates \
    fonts-noto-cjk \
    fonts-liberation \
    libnss3 \
    libnspr4 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libasound2 \
    libpango-1.0-0 \
    libcairo2 \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=builder /app /app

# Install Chromium for headed Playwright GUI automation inside Xvfb
RUN ./node_modules/.bin/playwright install chromium || npx playwright install chromium

RUN mkdir -p /workspace /data/memories /data/skills /data/browser-profile /var/log/supervisor

COPY infra/sandbox-image/supervisord.conf /etc/supervisor/conf.d/tracking-harness.conf
COPY infra/sandbox-image/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

EXPOSE 14310 5900 6080

VOLUME ["/workspace", "/data"]

ENTRYPOINT ["/entrypoint.sh"]
