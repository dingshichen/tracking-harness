#!/usr/bin/env bash
# 独立浏览器池槽位入口：直接启动极简 browser-slot-agent（Xvfb、Chromium 与仅绑定 127.0.0.1 的 x11vnc/websockify 均按需拉起）。
# 作者: ding.shichen
set -euo pipefail

mkdir -p /var/lib/browser-slot
exec node /app/browser-slot-agent/dist/bin.js
