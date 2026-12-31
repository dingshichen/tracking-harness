# 云端轻量执行沙箱镜像（默认产出无 Chromium / 无 X11 / 非 root 的 sandbox-lite 运行时；
# 浏览器能力由独立弹性 Browser Pool 经内网 CDP 承载；可选 --target runtime-desktop 兼容旧桌面模式）。
# 作者: ding.shichen
ARG RUNTIME_BASE=node:22-bookworm-slim

FROM node:22-bookworm-slim AS base

ARG APT_MIRROR=""
ARG NPM_REGISTRY=https://registry.npmmirror.com

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN if [ -n "$APT_MIRROR" ] && [ -f /etc/apt/sources.list.d/debian.sources ]; then \
      sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources; \
    fi \
 && corepack enable \
 && if [ -n "$NPM_REGISTRY" ] && [ "$NPM_REGISTRY" != "none" ] && [ "$NPM_REGISTRY" != "off" ] && [ "$NPM_REGISTRY" != "false" ]; then npm config set registry "$NPM_REGISTRY"; fi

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
 && pnpm --filter @tracking-harness/harness-server build \
 && pnpm --filter @tracking-harness/harness-server deploy --prod --legacy /prod/harness-server
# ponytail: deploy --legacy 不给 workspace 包链外部依赖；pnpm 自己链上之后删掉这步
COPY infra/sandbox-image/link-deployed-deps.mjs /tmp/link-deployed-deps.mjs
RUN node /tmp/link-deployed-deps.mjs /app /prod/harness-server

# ==============================================================================
# 可选兼容目标：带完整 X11/VNC 与本地 Chromium 的桌面镜像（--target runtime-desktop）
# ==============================================================================
FROM ${RUNTIME_BASE} AS runtime-desktop

ARG APT_MIRROR=""
ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
ARG MAVEN_MIRROR_URL=https://maven.aliyun.com/repository/public
ARG PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright
LABEL org.opencontainers.image.variant="sandbox-desktop"

RUN if [ -n "$APT_MIRROR" ] && [ -f /etc/apt/sources.list.d/debian.sources ]; then \
      sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources; \
    fi \
 && if ! command -v Xvfb >/dev/null 2>&1; then \
      apt-get update && apt-get install -y --no-install-recommends -o Acquire::Retries=5 \
        xvfb openbox x11vnc websockify novnc supervisor git ripgrep poppler-utils \
        curl ca-certificates fonts-noto-cjk fonts-liberation \
        libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
        libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 \
        libasound2 libpango-1.0-0 libcairo2 \
      && rm -rf /var/lib/apt/lists/*; \
    fi

ENV DEBIAN_FRONTEND=noninteractive
ENV DISPLAY=:99
ENV HARNESS_DRIVER_MODE=sandbox
ENV HARNESS_SERVER_HOST=0.0.0.0
ENV HARNESS_SERVER_PORT=14310
ENV SANDBOX_WORKSPACE_DIR=/workspace
ENV SANDBOX_DATA_DIR=/data
ENV SANDBOX_DB_PATH=/data/harness.db
ENV SANDBOX_ENABLE_DESKTOP=true
ENV SANDBOX_BROWSER_MODE=local_gui
ENV SANDBOX_VNC_WS_URL=ws://127.0.0.1:6080
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV PLAYWRIGHT_DOWNLOAD_HOST=$PLAYWRIGHT_DOWNLOAD_HOST
ENV PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT=120000

WORKDIR /app
COPY --from=builder /prod/harness-server /app/packages/harness-server
RUN mkdir -p /workspace /data/memories /data/skills /data/browser-profile /var/log/supervisor /ms-playwright \
 && node -e 'const fs=require("fs"),path=require("path"),{createRequire}=require("module"),{execFileSync}=require("child_process"); const dir=path.dirname(createRequire("/app/packages/harness-server/node_modules/@tracking-harness/driver-sandbox/package.json").resolve("playwright/package.json")); const bin=path.join(dir,"cli.js"); if(!fs.existsSync(require(dir).chromium.executablePath())) execFileSync(process.execPath,[bin,"install","chromium"],{stdio:"inherit"}); if(!fs.existsSync(require(dir).chromium.executablePath())){console.error("Missing Chromium:",require(dir).chromium.executablePath());process.exit(1);}'
COPY infra/sandbox-image/supervisord.conf /etc/supervisor/conf.d/tracking-harness.conf
COPY infra/sandbox-image/configure-mirrors.sh /usr/local/bin/configure-mirrors.sh
COPY infra/sandbox-image/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh /usr/local/bin/configure-mirrors.sh \
 && NPM_REGISTRY="$NPM_REGISTRY" PIP_INDEX_URL="$PIP_INDEX_URL" MAVEN_MIRROR_URL="$MAVEN_MIRROR_URL" \
    /usr/local/bin/configure-mirrors.sh --system

ARG SANDBOX_BUILD_VERSION=dev
LABEL org.opencontainers.image.revision="$SANDBOX_BUILD_VERSION"
ENV SANDBOX_BUILD_VERSION=$SANDBOX_BUILD_VERSION

EXPOSE 14310 5900 6080
VOLUME ["/workspace", "/data"]
ENTRYPOINT ["/entrypoint.sh"]

# ==============================================================================
# 默认生产目标：极简无浏览器执行沙箱（sandbox-lite，非 root 运行）
# ==============================================================================
FROM node:22-bookworm-slim AS runtime

ARG APT_MIRROR=""
ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
ARG MAVEN_MIRROR_URL=https://maven.aliyun.com/repository/public
ARG PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright
LABEL org.opencontainers.image.variant="sandbox-lite"

ENV DEBIAN_FRONTEND=noninteractive
ENV HARNESS_DRIVER_MODE=sandbox
ENV HARNESS_SERVER_HOST=0.0.0.0
ENV HARNESS_SERVER_PORT=14310
ENV SANDBOX_WORKSPACE_DIR=/workspace
ENV SANDBOX_DATA_DIR=/data
ENV SANDBOX_DB_PATH=/data/harness.db
ENV SANDBOX_ENABLE_DESKTOP=false
ENV SANDBOX_BROWSER_MODE=disabled

RUN if [ -n "$APT_MIRROR" ] && [ -f /etc/apt/sources.list.d/debian.sources ]; then \
      sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources; \
    fi \
 && apt-get update && apt-get install -y --no-install-recommends -o Acquire::Retries=5 \
    git \
    ripgrep \
    poppler-utils \
    curl \
    ca-certificates \
    python3 \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd -g 10001 harness \
 && useradd -u 10001 -g 10001 -m -s /bin/bash harness

WORKDIR /app
COPY --from=builder /prod/harness-server /app/packages/harness-server
COPY infra/sandbox-image/configure-mirrors.sh /usr/local/bin/configure-mirrors.sh
COPY infra/sandbox-image/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh /usr/local/bin/configure-mirrors.sh \
 && NPM_REGISTRY="$NPM_REGISTRY" PIP_INDEX_URL="$PIP_INDEX_URL" MAVEN_MIRROR_URL="$MAVEN_MIRROR_URL" \
    /usr/local/bin/configure-mirrors.sh --system \
 && mkdir -p /workspace /data/memories /data/skills /data/browser-profile \
 && chown -R harness:harness /app /workspace /data

ARG SANDBOX_BUILD_VERSION=dev
LABEL org.opencontainers.image.revision="$SANDBOX_BUILD_VERSION"
ENV SANDBOX_BUILD_VERSION=$SANDBOX_BUILD_VERSION

USER harness

EXPOSE 14310
VOLUME ["/workspace", "/data"]
ENTRYPOINT ["/entrypoint.sh"]
