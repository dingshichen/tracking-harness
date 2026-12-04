# Tracking Harness Web 云端工作台生产镜像
# 作者: ding.shichen

FROM node:22-bookworm-slim AS builder

ARG CONTROL_CENTER_URL=""
ARG VITE_CONTROL_CENTER_URL=""
ARG CONTROL_CENTER_PORTAL_URL=""
ARG VITE_CONTROL_CENTER_PORTAL_URL=""
ARG NPM_REGISTRY=""

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
ENV CONTROL_CENTER_URL=$CONTROL_CENTER_URL
ENV VITE_CONTROL_CENTER_URL=${VITE_CONTROL_CENTER_URL:-$CONTROL_CENTER_URL}
ENV CONTROL_CENTER_PORTAL_URL=$CONTROL_CENTER_PORTAL_URL
ENV VITE_CONTROL_CENTER_PORTAL_URL=${VITE_CONTROL_CENTER_PORTAL_URL:-$CONTROL_CENTER_PORTAL_URL}

RUN corepack enable \
 && if [ -n "$NPM_REGISTRY" ]; then npm config set registry "$NPM_REGISTRY"; fi

WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/superagent-core/package.json packages/superagent-core/tsconfig.json ./packages/superagent-core/
COPY packages/protocol/package.json packages/protocol/tsconfig.json ./packages/protocol/
COPY packages/ui/package.json packages/ui/tsconfig.json ./packages/ui/
COPY apps/web/package.json apps/web/tsconfig.json ./apps/web/

RUN pnpm --filter @tracking-harness/web... install --frozen-lockfile --ignore-scripts

COPY packages/superagent-core/src ./packages/superagent-core/src
COPY packages/protocol/src ./packages/protocol/src
COPY packages/ui/src ./packages/ui/src
COPY apps/web/index.html apps/web/vite.config.ts ./apps/web/
COPY apps/web/src ./apps/web/src

RUN pnpm --filter @tracking-harness/superagent-core build \
 && pnpm --filter @tracking-harness/protocol build \
 && pnpm --filter @tracking-harness/web build

FROM nginx:1.27-alpine AS runtime

COPY --from=builder /app/apps/web/dist /usr/share/nginx/html
COPY deploy/docker/frontend-nginx.conf /etc/nginx/conf.d/default.conf
COPY deploy/docker/frontend-entrypoint.sh /docker-entrypoint.d/99-sync-assets.sh
RUN chmod +x /docker-entrypoint.d/99-sync-assets.sh && mkdir -p /var/cache/th-assets

EXPOSE 80
