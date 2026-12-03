#!/bin/sh
# 将当前构建的 hashed assets 增量同步至共享历史卷，防止发版后未刷新页面动态懒加载旧 chunk 404
# 作者: ding.shichen
set -eu

if [ -d /usr/share/nginx/html/assets ] && [ -d /var/cache/th-assets ]; then
  mkdir -p /var/cache/th-assets/assets
  cp -an /usr/share/nginx/html/assets/. /var/cache/th-assets/assets/ 2>/dev/null || \
    cp -a /usr/share/nginx/html/assets/. /var/cache/th-assets/assets/ 2>/dev/null || true
  # 清理 30 天前的过期历史静态 chunk，防止无限增长
  find /var/cache/th-assets/assets -type f -mtime +30 -delete 2>/dev/null || true
fi
