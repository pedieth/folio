#!/bin/sh
# Push the animated GM Farcaster stickers to KV.
# The worker serves /stickers/<name>.webp from "stkanim:<name>" and the
# share image /stickers/<name>.png from "stkhd:<name>" (1200x800).
#
# usage: CF_API_TOKEN=... CF_ACCOUNT_ID=... KV_NAMESPACE_ID=... ./upload-animated.sh <dir>
# <dir> holds <name>.webp (512x512 animated) and hd-<name>.png for each name below.
set -eu
dir=${1:?folder with the webp and png files}
api="https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/storage/kv/namespaces/$KV_NAMESPACE_ID/values"

put() {
  curl -fsS -X PUT -H "Authorization: Bearer $CF_API_TOKEN" \
    -H "Content-Type: application/octet-stream" --data-binary "@$2" "$api/$1" >/dev/null
  echo "ok $1"
}

for n in gm-warpee-hatch gm-prof-lesson gm-fox-assemble gm-warpee-countdown gm-prof-wagmi gm-fox-howl; do
  put "stkanim:$n" "$dir/$n.webp"
  put "stkhd:$n" "$dir/hd-$n.png"
done
