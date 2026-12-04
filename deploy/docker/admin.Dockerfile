# Tracking Harness 独立中控管理台（Admin）生产镜像
# 作者: ding.shichen

FROM node:22-bookworm-slim AS builder

ARG CONTROL_CENTER_URL=""
ARG VITE_CONTROL_CENTER_URL=""
ARG NPM_REGISTRY=""

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
ENV CONTROL_CENTER_URL=$CONTROL_CENTER_URL
ENV VITE_CONTROL_CENTER_URL=${VITE_CONTROL_CENTER_URL:-$CONTROL_CENTER_URL}

RUN corepack enable \
 && if [ -n "$NPM_REGISTRY" ]; then npm config set registry "$NPM_REGISTRY"; fi

WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/superagent-core/package.json packages/superagent-core/tsconfig.json ./packages/superagent-core/
COPY packages/protocol/package.json packages/protocol/tsconfig.json ./packages/protocol/
COPY packages/ui/package.json packages/ui/tsconfig.json ./packages/ui/
COPY apps/admin/package.json apps/admin/tsconfig.json ./apps/admin/

RUN pnpm --filter @tracking-harness/admin... install --frozen-lockfile --ignore-scripts

COPY packages/superagent-core/src ./packages/superagent-core/src
COPY packages/protocol/src ./packages/protocol/src
COPY packages/ui/src ./packages/ui/src
COPY apps/admin/index.html apps/admin/vite.config.ts ./apps/admin/
COPY apps/admin/src ./apps/admin/src

RUN pnpm --filter @tracking-harness/superagent-core build \
 && pnpm --filter @tracking-harness/protocol build \
 && pnpm --filter @tracking-harness/admin build

FROM nginx:1.27-alpine AS runtime

COPY --from=builder /app/apps/admin/dist /usr/share/nginx/html
COPY deploy/docker/frontend-nginx.conf /etc/nginx/conf.d/default.conf
COPY deploy/docker/frontend-entrypoint.sh /docker-entrypoint.d/99-sync-assets.sh
RUN chmod +x /docker-entrypoint.d/99-sync-assets.sh && mkdir -p /var/cache/th-assets /var/lib/th-desktop-releases

EXPOSE 80
