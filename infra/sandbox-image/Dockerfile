ARG RUNTIME_BASE=node:22-bookworm-slim

FROM node:22-bookworm-slim AS base

ARG APT_MIRROR=""
ARG NPM_REGISTRY=""

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN if [ -n "$APT_MIRROR" ] && [ -f /etc/apt/sources.list.d/debian.sources ]; then \
      sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources; \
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
COPY packages/harness-server/package.json packages/harness-server/tsconfig.json ./packages/harness-server/

RUN pnpm --filter @tracking-harness/harness-server... install --frozen-lockfile

COPY packages/superagent-core/src ./packages/superagent-core/src
COPY packages/protocol/src ./packages/protocol/src
COPY packages/harness-core/src ./packages/harness-core/src
COPY packages/driver-local/src ./packages/driver-local/src
COPY packages/driver-sandbox/src ./packages/driver-sandbox/src
COPY packages/harness-server/src ./packages/harness-server/src

RUN pnpm --filter @tracking-harness/superagent-core build \
 && pnpm --filter @tracking-harness/protocol build \
 && pnpm --filter @tracking-harness/harness-core build \
 && pnpm --filter @tracking-harness/driver-local build \
 && pnpm --filter @tracking-harness/driver-sandbox build \
 && pnpm --filter @tracking-harness/harness-server build

FROM ${RUNTIME_BASE} AS runtime

ARG APT_MIRROR=""
RUN if [ -n "$APT_MIRROR" ] && [ -f /etc/apt/sources.list.d/debian.sources ]; then \
      sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources; \
    fi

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
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright
ENV PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT=120000

# 自定义基础镜像已预装这些包和 Chromium；回退到 node 官方镜像时才现场安装。
RUN if ! command -v Xvfb >/dev/null 2>&1; then \
      apt-get update && apt-get install -y --no-install-recommends -o Acquire::Retries=5 \
        xvfb openbox x11vnc websockify novnc supervisor git ripgrep poppler-utils \
        curl ca-certificates fonts-noto-cjk fonts-liberation \
        libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
        libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 \
        libasound2 libpango-1.0-0 libcairo2 \
      && rm -rf /var/lib/apt/lists/*; \
    fi

WORKDIR /app
RUN rm -rf /app/* /app/.[!.]* /app/..?* 2>/dev/null || true
COPY --from=builder /app /app

# 优先复用基础镜像中已预装的 /ms-playwright 或 /root/.cache/ms-playwright，绝不重复下载 Chromium
RUN if ! ls -d /ms-playwright/chromium-* >/dev/null 2>&1; then \
      if ls -d /root/.cache/ms-playwright/chromium-* >/dev/null 2>&1; then \
        mkdir -p /ms-playwright && mv /root/.cache/ms-playwright/* /ms-playwright/; \
      else \
        ./packages/driver-sandbox/node_modules/.bin/playwright install chromium; \
      fi; \
    fi

RUN mkdir -p /workspace /data/memories /data/skills /data/browser-profile /var/log/supervisor

COPY infra/sandbox-image/supervisord.conf /etc/supervisor/conf.d/tracking-harness.conf
COPY infra/sandbox-image/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

EXPOSE 14310 5900 6080

VOLUME ["/workspace", "/data"]

ENTRYPOINT ["/entrypoint.sh"]
