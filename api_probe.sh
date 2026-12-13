#!/bin/sh
# Read-only probe of the deployed Folio worker: every route below must answer without a 5xx.
# Used by check.py (skip it with NOPROBE=1). GET requests only; nothing is written.
#
# Environment (all optional; keys are read from the environment only and are never printed):
#   FOLIO_URL    base URL to probe (default https://folio.pedieth.workers.dev)
#   ADMIN_KEY    if set, also probes the read-only admin route /admin/store
#   FC_API_KEY   if set, also checks that the Farcaster client API accepts the key
#   PROBE_TIMEOUT  seconds per request (default 25)
set -u
BASE="${FOLIO_URL:-https://folio.pedieth.workers.dev}"
BASE="${BASE%/}"
T="${PROBE_TIMEOUT:-25}"
UA="folio-api-probe/1.0"
fail=0; n=0

# code <url> [curl args...] -> prints the HTTP status (000 on network error)
code() { u="$1"; shift; curl -s -o /dev/null -w '%{http_code}' -A "$UA" --max-time "$T" "$@" "$u" 2>/dev/null || true; }

# probe <label> <status>: label never contains a key
probe() {
  n=$((n + 1))
  case "$2" in
    5*|000) echo "FAIL $1 -> $2"; fail=$((fail + 1)) ;;
    *) echo "ok   $1 -> $2" ;;
  esac
}

for p in / /api/feed /api/gmf /api/news /api/ns /api/parts /api/pulse /api/updates /api/sealed /api/game "/api/quote?s=AAPL" /sitemap.xml; do
  probe "GET $p" "$(code "$BASE$p")"
done

# one real article from the feed, plus its share image
H=$(curl -s -A "$UA" --max-time "$T" "$BASE/api/feed" 2>/dev/null | grep -o '"h":"0x[0-9a-fA-F]*"' | head -n 1 | cut -d'"' -f4)
if [ -n "$H" ]; then
  probe "GET /api/article?h=$H" "$(code "$BASE/api/article?h=$H")"
  probe "GET /og/$H.png" "$(code "$BASE/og/$H.png")"
else
  echo "FAIL could not read an article hash from /api/feed"; fail=$((fail + 1))
fi

if [ -n "${ADMIN_KEY:-}" ]; then
  # key goes through a curl config on stdin, so it is not in argv or in any output
  s=$(printf 'url = "%s/admin/store?k=%s"\n' "$BASE" "$ADMIN_KEY" | curl -s -o /dev/null -w '%{http_code}' -A "$UA" --max-time "$T" -K - 2>/dev/null || true)
  probe "GET /admin/store (ADMIN_KEY)" "$s"
  case "$s" in 200|5*|000) ;; *) echo "FAIL /admin/store with ADMIN_KEY should be 200, got $s"; fail=$((fail + 1)) ;; esac
fi

if [ -n "${FC_API_KEY:-}" ]; then
  s=$(printf 'header = "Authorization: Bearer %s"\n' "$FC_API_KEY" | curl -s -o /dev/null -w '%{http_code}' -A "$UA" --max-time "$T" -K - "https://api.farcaster.xyz/v2/me" 2>/dev/null || true)
  probe "GET api.farcaster.xyz/v2/me (FC_API_KEY)" "$s"
  case "$s" in 200|5*|000) ;; *) echo "FAIL FC_API_KEY rejected ($s)"; fail=$((fail + 1)) ;; esac
fi

echo "api probe: $((n - fail))/$n ok against $BASE"
[ "$fail" -eq 0 ]
