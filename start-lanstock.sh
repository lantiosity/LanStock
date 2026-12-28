#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [ ! -d node_modules ]; then pnpm install; fi
if [ ! -f dist/index.html ] || [ ! -f dist-server/index.js ]; then pnpm run build; fi
# 端口优先级：当前环境变量 > .env 中的 PORT > 8787（与 node 服务端一致）
display_port="${PORT:-}"
if [ -z "$display_port" ] && [ -f .env ]; then
  display_port="$(sed -n 's/^[[:space:]]*PORT[[:space:]]*=[[:space:]]*//p' .env | head -n 1 | tr -d "\r\"'" | xargs)"
fi
display_port="${display_port:-8787}"
echo "LanStock 正在启动：http://localhost:${display_port}"
echo "按 Ctrl+C 停止服务。"
node dist-server/index.js
