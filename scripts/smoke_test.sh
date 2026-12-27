#!/usr/bin/env bash
# Smoke-test a deployed SkipperCast site. Usage: scripts/smoke_test.sh https://site [build-id]
# Pass "" as the build id to skip the build match. The build id defaults to the one stamped on dist/client's pages (the build just deployed); the
# test waits up to two minutes for that build to be served, then checks pages (/, /map, /coast),
# feeds, the service worker and that forged identity headers are refused.
# Rollout supplies SMOKE_COMMIT for exact revision and deploy.json verification,
# and SMOKE_VERSION to send every smoke request to the candidate during the split.
set -euo pipefail
SITE=${1:?usage: smoke_test.sh <site-url> [build-id]}
SITE=${SITE%/}
# Every page is stamped NAME.<build>.html (FE-61 removed index.html). A glob, not ls: under pipefail a failed ls aborts the script.
if [ "$#" -lt 2 ]; then
  BUILD=
  for page in dist/client/*.*.html; do
    [[ $page =~ \.([0-9a-f]{10})\.html$ ]] && { BUILD=${BASH_REMATCH[1]}; break; }
  done
else
  BUILD=$2
fi
fail() { echo "::error::Smoke test: $*"; exit 1; }
override=()
if [ -n "${SMOKE_VERSION:-}" ]; then
  override=(-H "Cloudflare-Workers-Version-Overrides: skippercast=\"$SMOKE_VERSION\"")
fi
get() { curl -fsS --max-time 20 "${override[@]}" "$@"; }
has() { case "$1" in *"$2"*) return 0;; *) return 1;; esac; }
revision_ok() {
  [ -z "${SMOKE_COMMIT:-}" ] || jq -e --arg sha "$SMOKE_COMMIT" '.revision == $sha' <<<"$health" >/dev/null
}

for attempt in $(seq 1 12); do
  health=$(get "$SITE/api/health" || true)
  served=$(printf '%s' "$health" | python3 -c "import json,sys;print(json.load(sys.stdin).get('build',''))" 2>/dev/null || true)
  if { [ -z "$BUILD" ] || [ "$served" = "$BUILD" ]; } && revision_ok; then break; fi
  echo "Waiting for build $BUILD (serving '${served:-none}')…"; sleep 10
done
has "$health" '"service":"SkipperCast"' || fail "/api/health did not identify SkipperCast: $health"
[ -z "$BUILD" ] || [ "$served" = "$BUILD" ] || fail "site serves build '$served', expected '$BUILD'"
revision_ok || fail 'site did not serve the expected Worker revision'
if [ -n "${SMOKE_COMMIT:-}" ]; then
  rollout="${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}"
  # Each Cloudflare location receives a new deployment on its own. Until it has, it ignores the version
  # override (or, after promotion, still serves the previous version), even when /api/health was just
  # answered by the new one. Good deploys were rolled back that way pinned (runs 49555222192, 50925974467,
  # 51120303895) and promoted (48533084770, 48596120847), so both are read again, up to 12 tries.
  for attempt in $(seq 1 12); do
    receipt=$(get "$SITE/deploy.json?smoke=$rollout-${SMOKE_VERSION:-promoted}-$attempt" || true)
    if jq -e --arg sha "$SMOKE_COMMIT" --arg rollout "$rollout" '.commit == $sha and .rollout == $rollout' <<<"$receipt" >/dev/null; then
      break
    fi
    got=$(jq -c '{commit, rollout}' <<<"$receipt" 2>/dev/null || true)
    [ "$attempt" -lt 12 ] || fail "deploy.json did not confirm the expected commit and rollout attempt ($attempt tries): served ${got:-no valid receipt}"
    echo "Waiting for deploy.json to confirm rollout $rollout (try $attempt): served ${got:-no valid receipt}"; sleep "${SMOKE_RETRY_SLEEP:-10}"
  done
fi
echo "health ok (build ${served:-unknown})"

# Read whole bodies before matching: with pipefail, "curl | grep -q" fails when
# grep exits early and curl gets SIGPIPE on the rest of the page.
home=$(get "$SITE/") || fail "home page not served"
case "$home" in *'<title>'*) ;; *) fail "home page has no <title>";; esac
echo "home page ok"

# FE-60: /map and /coast. On the current Worker / is the landing, /map the app
# and /coast redirects to it; after a rollback to a Worker built before FE-61
# / is the v1 shell, /map is dark and answers only with ?ui=v2, and /coast is
# the standalone page. Either way each must end at a page.
if has "$home" 'class="landing-body"'; then map_path=/map; else map_path='/map?ui=v2'; fi
map=$(get "$SITE$map_path") || fail "$map_path not served"
has "$map" '<title>' || fail "$map_path has no <title>"
echo "map page ok ($map_path)"
coast=$(get -L "$SITE/coast") || fail "/coast not served"
has "$coast" '<title>' || fail "/coast has no <title>"
echo "coast page ok"

sw=$(get -D - -o /dev/null "$SITE/sw.js") || fail "/sw.js not served"
# Either the Worker's no-cache or Cloudflare static assets'
# default "max-age=0, must-revalidate": both force revalidation on every check.
grep -qiE '^cache-control:.*(no-cache|max-age=0)' <<<"$sw" || fail "/sw.js must be revalidated on every request (no-cache or max-age=0)"
echo "service worker ok"

get "$SITE/feeds/conditions/latest.json" | python3 -c "import json,sys;json.load(sys.stdin)" || fail "live feed is not valid JSON"
echo "live feed ok"

session=$(get "$SITE/api/session")
has "$session" '"publicKey":"' || fail "/api/session has no Web Push public key: VAPID secrets are not deployed"
echo "push public key ok"

forged=$(get -H 'oai-authenticated-user-id: smoke-test' -H 'oai-authenticated-user-email: smoke@example.test' "$SITE/api/session")
has "$forged" '"signedIn":false' || fail "a forged identity header was accepted: $forged"
echo "identity headers refused"
echo "Smoke test passed for $SITE"
