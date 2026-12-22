#!/usr/bin/env bash
# Read the staging copy back (docs/staging.md): scripts/staging/read_back.sh <address> <commit>
# Waits up to two minutes for that commit, then checks the test-copy line, the search-engine header, the live
# feed and that nothing can be sent.
set -euo pipefail
SITE=${1:?usage: read_back.sh <address> <commit>}
COMMIT=${2:?usage: read_back.sh <address> <commit>}
[[ "$SITE" =~ ^https://skippercast-staging\.[a-z0-9-]+\.workers\.dev$|^http://localhost:[0-9]+$ ]] || { echo '::error::That is not the staging address.'; exit 1; }
[[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || { echo '::error::That is not a full commit.'; exit 1; }
fail() { echo "::error::Staging read-back: $*"; exit 1; }
get() { curl -fsS --max-time 20 "$@"; }

for attempt in $(seq 1 12); do
  if get "$SITE/deploy.json?try=$attempt" 2>/dev/null | jq -e --arg sha "$COMMIT" '.staging == true and .commit == $sha' >/dev/null 2>&1; then break; fi
  [ "$attempt" -lt 12 ] || fail "it doesn't answer with commit $COMMIT"
  echo "Waiting for commit $COMMIT (try $attempt)"; sleep "${STAGING_RETRY_SLEEP:-10}"
done
echo "Version: $COMMIT"

# Whole answers are kept before matching: with pipefail, "curl | grep -q" can fail on a page that is fine.
for path in / /map /privacy; do
  page=$(get -L -i -H 'Accept: text/html' -H 'Sec-Fetch-Mode: navigate' "$SITE$path") || fail "$path isn't served"
  grep -q 'data-staging' <<<"$page" || fail "$path doesn't say it is a test copy"
  grep -qi '^x-robots-tag: noindex, nofollow' <<<"$page" || fail "$path doesn't turn search engines away"
done
echo 'Every page read says it is a test copy and turns search engines away.'
[[ "$(get "$SITE/robots.txt")" == *'Disallow: /'* ]] || fail 'robots.txt lets search engines in'
feed=$(get "$SITE/feeds/conditions/latest.json") || fail "the live forecast feed can't be read"
jq -e '.generated_at // .completed_at' <<<"$feed" >/dev/null || fail "the live forecast feed isn't readable"
echo 'It reads the live forecast feed.'
session=$(get "$SITE/api/session") || fail "/api/session isn't served"
jq -e '(.publicKey // "") == ""' <<<"$session" >/dev/null || fail 'it holds a push key, so it could message a phone'
echo 'It has no key to message anyone.'
