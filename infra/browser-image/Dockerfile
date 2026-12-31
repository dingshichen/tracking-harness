# 独立弹性浏览器池槽位镜像（tracking-harness/browser-slot）：
# - 仅包含极简 @tracking-harness/browser-slot-agent + Xvfb + Headed Chromium + 按需 x11vnc/websockify；
# - 彻底剔除 openbox、supervisord、driver-local、better-sqlite3 与 harness-server；
# - 容器内仅 14320 端口对外暴露（强 x-browser-slot-token 鉴权），CDP (9222) 与 noVNC (6080) 均收口至 127.0.0.1；
# - 非 root（UID 10002）运行，复用 sandbox-base 的 /ms-playwright 预装 Chromium 缓存。
# 作者: ding.shichen
ARG BROWSER_BASE=tracking-harness/sandbox-base:bookworm

FROM ${BROWSER_BASE} AS browser-cache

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

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/browser-slot-agent/package.json packages/browser-slot-agent/tsconfig.json ./packages/browser-slot-agent/

RUN pnpm --filter @tracking-harness/browser-slot-agent... install --frozen-lockfile

COPY packages/browser-slot-agent/src ./packages/browser-slot-agent/src

RUN pnpm --filter @tracking-harness/browser-slot-agent build \
 && pnpm --filter @tracking-harness/browser-slot-agent deploy --prod --legacy /prod/browser-slot-agent

FROM node:22-bookworm-slim AS runtime

ARG APT_MIRROR=""
ARG PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright
LABEL org.opencontainers.image.variant="browser-slot"

ENV DEBIAN_FRONTEND=noninteractive
ENV DISPLAY=:99
ENV BROWSER_SLOT_HOST=0.0.0.0
ENV BROWSER_SLOT_PORT=14320
ENV BROWSER_SLOT_CDP_PORT=9222
ENV BROWSER_SLOT_VNC_PORT=5900
ENV BROWSER_SLOT_NOVNC_PORT=6080
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV PLAYWRIGHT_DOWNLOAD_HOST=$PLAYWRIGHT_DOWNLOAD_HOST
ENV PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT=120000

RUN if [ -n "$APT_MIRROR" ] && [ -f /etc/apt/sources.list.d/debian.sources ]; then \
      sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources; \
    fi \
 && apt-get update && apt-get install -y --no-install-recommends -o Acquire::Retries=5 \
    tini xvfb x11vnc websockify novnc ca-certificates fonts-noto-cjk fonts-liberation \
    libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
    libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 \
    libasound2 libpango-1.0-0 libcairo2 \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd -g 10002 browser \
 && useradd -u 10002 -g 10002 -m -s /bin/bash browser

WORKDIR /app
COPY --from=browser-cache /ms-playwright /ms-playwright
COPY --from=builder /prod/browser-slot-agent /app/browser-slot-agent
COPY infra/browser-image/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh \
 && mkdir -p /tmp/.X11-unix /var/lib/browser-slot /ms-playwright \
 && (node -e 'const fs=require("fs"),{chromium}=require("/app/browser-slot-agent/node_modules/playwright"); process.exit(fs.existsSync(chromium.executablePath()) ? 0 : 1);' \
     || node /app/browser-slot-agent/node_modules/playwright/cli.js install chromium) \
 && node -e 'const fs=require("fs"),{chromium}=require("/app/browser-slot-agent/node_modules/playwright"); if(!fs.existsSync(chromium.executablePath())){console.error("Missing Chromium:",chromium.executablePath());process.exit(1);}' \
 && chmod 1777 /tmp/.X11-unix \
 && chown -R browser:browser /app /var/lib/browser-slot \
 && if [ -d /ms-playwright ]; then chmod -R a+rX /ms-playwright; fi

ARG BROWSER_SLOT_BUILD_VERSION=dev
LABEL org.opencontainers.image.revision="$BROWSER_SLOT_BUILD_VERSION"
ENV BROWSER_SLOT_BUILD_VERSION=$BROWSER_SLOT_BUILD_VERSION

USER browser

EXPOSE 14320
ENTRYPOINT ["/usr/bin/tini", "--", "/entrypoint.sh"]
