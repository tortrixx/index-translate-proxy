#!/usr/bin/env bash
# 验证当前网络能否直连域名（绕过本地代理）
#
#   ./scripts/verify-domain.sh api.example.com
#
# 检查顺序：DNS 解析 → 直连 TLS/HTTP → 完整验收
set -uo pipefail

DOMAIN="${1:-}"
if [[ ! "$DOMAIN" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]]; then
  echo "用法: $0 <域名>"
  echo "例如: $0 api.example.com"
  exit 2
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# 关键：清掉本地代理相关环境，测的才是真实直连
unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy NODE_USE_ENV_PROXY

echo "目标：https://$DOMAIN/v1"
echo

echo "== 1) DNS 解析 =="
if ! IPS="$(dig +short "$DOMAIN" A "$DOMAIN" AAAA | tr '\n' ' ')"; then
  echo "  ✗ DNS 查询失败"
  exit 1
fi
echo "  $DOMAIN -> ${IPS:-（无记录）}"
case "$IPS" in
  "")
    echo "  ✗ 没有解析记录，请核对 Vercel Domains 给出的 DNS 配置"
    exit 1
    ;;
  *104.21.*|*172.67.*|*172.64.*|*104.16.*)
    echo "  ⚠️ 解析到 Cloudflare IP：CNAME 很可能还是【橙云 / 代理开启】"
    echo "     若遇到挑战页，可以用 DNS only（灰云）复验"
    ;;
esac

echo
echo "== 2) 直连 TLS / HTTP（不走代理）=="
if ! CODE="$(curl -sS -o /dev/null --noproxy '*' --max-time 20 -w '%{http_code}' "https://$DOMAIN/v1")"; then
  echo "  ✗ 直连失败，请核对 DNS、证书和当前网络的连通性"
  exit 1
fi
echo "  GET /v1 -> HTTP $CODE"
case "$CODE" in
  200|401) ;;
  *)
    echo "  ✗ 非预期响应。请检查项目部署、域名关联和可能的挑战页"
    exit 1
    ;;
esac

echo
echo "== 3) 完整验收（含流式、批量 JSON、CORS 预检）=="
PROXY_URL="https://$DOMAIN" node "$ROOT/test/live-check.mjs"
