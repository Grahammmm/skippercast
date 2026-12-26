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
# While the switch for made-up feeds is on, no forecast here proves anything.
get "$SITE/deploy.json?feeds=1" | jq -e '.test_feeds == false' >/dev/null || fail "made-up feeds are switched on: delete staging/test-feeds-on in the staging bucket, wait a minute and run this again"
# One answer gives both: its ETag says where the forecast came from (server/staging.ts), also when it is an older
# answer from a cache, and its run is the live site's own. A new run can come out in between.
for attempt in $(seq 1 6); do
  answer=$(get -i "$SITE/feeds/conditions/latest.json") || fail "the forecast feed can't be read"
  origin=$(sed -n '/^[[:space:]]*$/q; s/^[Ee][Tt][Aa][Gg]: *\(W\/\)\{0,1\}"\(live\|test\)-.*/\2/p' <<<"$answer")
  feed=$(sed '1,/^[[:space:]]*$/d' <<<"$answer" | jq -r '.run_id // empty') || fail "the forecast feed can't be read"
  live=$(get "${STAGING_LIVE_FEED:-https://skippercast.com/feeds/conditions/latest.json}" | jq -r '.run_id // empty') || fail "the live site's feed can't be read, so there is nothing to compare with"
  if [ "$origin" = live ] && [ -n "$feed" ] && [ "$feed" = "$live" ]; then break; fi
  [ "$attempt" -lt 6 ] || { [ "$origin" = live ] || fail "its forecast didn't come from the live site (${origin:-no mark}): wait ten minutes and run this again"
    fail "its forecast isn't the live site's: the live feed doesn't come through"; }
  sleep "${STAGING_RETRY_SLEEP:-20}"
done
echo 'It reads the live forecast feed: the same run as skippercast.com.'
session=$(get "$SITE/api/session") || fail "/api/session isn't served"
jq -e '(.publicKey // "") == ""' <<<"$session" >/dev/null || fail 'it holds a push key, so it could message a phone'
echo 'It has no key to message anyone.'
