# 沙箱基础镜像：系统包 + Playwright Chromium。只在改依赖或浏览器版本时重建。
# 作者: ding.shichen
FROM node:22-bookworm-slim

ARG APT_MIRROR=""
ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
ARG MAVEN_MIRROR_URL=https://maven.aliyun.com/repository/public
ARG PLAYWRIGHT_VERSION=1.65.1
ARG PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright

ENV DEBIAN_FRONTEND=noninteractive
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV PLAYWRIGHT_DOWNLOAD_HOST=$PLAYWRIGHT_DOWNLOAD_HOST
ENV PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT=120000

RUN if [ -n "$APT_MIRROR" ] && [ -f /etc/apt/sources.list.d/debian.sources ]; then \
      sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources; \
    fi \
 && apt-get update && apt-get install -y --no-install-recommends -o Acquire::Retries=5 \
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
 && rm -rf /var/lib/apt/lists/* \
 && if [ -n "$NPM_REGISTRY" ] && [ "$NPM_REGISTRY" != "none" ] && [ "$NPM_REGISTRY" != "off" ] && [ "$NPM_REGISTRY" != "false" ]; then npm config set registry "$NPM_REGISTRY"; fi \
 && npm install -g "playwright@${PLAYWRIGHT_VERSION}" \
 && playwright install chromium \
 && npm uninstall -g playwright \
 && npm cache clean --force

COPY infra/sandbox-image/configure-mirrors.sh /usr/local/bin/configure-mirrors.sh
RUN chmod +x /usr/local/bin/configure-mirrors.sh \
 && NPM_REGISTRY="$NPM_REGISTRY" PIP_INDEX_URL="$PIP_INDEX_URL" MAVEN_MIRROR_URL="$MAVEN_MIRROR_URL" \
    /usr/local/bin/configure-mirrors.sh --system
