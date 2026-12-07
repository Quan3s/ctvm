#!/usr/bin/env bash
# Cài Cloudflare WARP + bật proxy mode (SOCKS5) + DNS 1.1.1.1.
# Dùng khi chạy trên VPS/máy tự mua (cần root). Không chạy trong Railway.
#
# Sau khi chạy:
#   export PROXY_URL=socks5://127.0.0.1:40000
#   npm start
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Cần root: sudo bash scripts/setup-warp.sh"
  exit 1
fi

if ! command -v warp-cli >/dev/null 2>&1; then
  echo "📦 Cài Cloudflare WARP..."
  apt-get update
  apt-get install -y ca-certificates curl gnupg
  install -d -m 0755 /usr/share/keyrings
  curl -fsSL https://pkg.cloudflareclient.com/pubkey.gpg \
    | gpg --dearmor -o /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg
  . /etc/os-release
  echo "deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ ${VERSION_CODENAME} main" \
    > /etc/apt/sources.list.d/cloudflare-client.list
  apt-get update
  apt-get install -y cloudflare-warp
fi

echo "🌐 Cấu hình WARP proxy mode..."
if ! warp-cli --accept-tos registration show >/dev/null 2>&1; then
  warp-cli --accept-tos registration new
fi
warp-cli --accept-tos mode proxy
warp-cli --accept-tos proxy port 40000 || true
warp-cli --accept-tos connect || true

echo "🧭 DNS 1.1.1.1..."
if command -v resolvectl >/dev/null 2>&1; then
  IFACE="$(ip route show default | awk '{print $5; exit}')"
  [ -n "$IFACE" ] && resolvectl dns "$IFACE" 1.1.1.1 || true
else
  cp -n /etc/resolv.conf /etc/resolv.conf.bak 2>/dev/null || true
  echo "nameserver 1.1.1.1" > /etc/resolv.conf
fi

sleep 2
echo "✅ Xong. Proxy: socks5://127.0.0.1:40000"
echo "   export PROXY_URL=socks5://127.0.0.1:40000"
warp-cli --accept-tos status || true
