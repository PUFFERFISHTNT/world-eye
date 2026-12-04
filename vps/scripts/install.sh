#!/usr/bin/env bash
# 在 Linux VPS 上安装 world-eye-server（幂等，可以重跑）。
#   sudo bash scripts/install.sh [--port 8091]
set -euo pipefail

PORT=8091
while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    *) echo "未知参数：$1"; exit 2 ;;
  esac
done

SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR=/opt/world-eye-server
DATA_DIR=/var/lib/world-eye-server
CONF_DIR=/etc/world-eye-server

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ] || ! "$NODE_BIN" -e '
const [major, minor] = process.versions.node.split(".").map(Number)
process.exitCode = major > 22 || (major === 22 && minor >= 13) ? 0 : 1
'; then
  echo "需要 Node.js 22.13 或以上；请把该版本的 node 放进安装时的 PATH。" >&2
  exit 1
fi

install -d "$APP_DIR" "$DATA_DIR/devices" "$CONF_DIR"
# 在 /opt 里就地跑的时候别自己拷自己（cp 会报 same file）
if [ "$SRC_DIR" != "$APP_DIR" ]; then
  cp -r "$SRC_DIR/src" "$APP_DIR/"
  install -d "$APP_DIR/scripts"
  install -m 755 "$SRC_DIR/scripts/collab-dispatch.mjs" "$APP_DIR/scripts/"
  cp -r "$SRC_DIR/systemd" "$APP_DIR/" 2>/dev/null || true
fi

# 令牌只生成一次；已有就沿用，别把已经配好的设备踢下线。
if [ ! -s "$CONF_DIR/token" ]; then
  head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$CONF_DIR/token"
  chmod 600 "$CONF_DIR/token"
  echo "已生成令牌：$CONF_DIR/token"
fi

sed -e "s#^ExecStart=.*#ExecStart=$NODE_BIN $APP_DIR/src/server.mjs --port $PORT --data $DATA_DIR --token-file $CONF_DIR/token#" \
    "$SRC_DIR/systemd/world-eye-server.service" > /etc/systemd/system/world-eye-server.service

systemctl daemon-reload
systemctl enable world-eye-server >/dev/null
systemctl restart world-eye-server
sleep 1
systemctl is-active world-eye-server
curl -fsS -o /dev/null -w "GET /api/health -> HTTP %{http_code}\n" "http://127.0.0.1:$PORT/api/health"
