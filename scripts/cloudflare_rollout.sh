#!/usr/bin/env bash
# Called by the serialized production workflow after a versions upload. The workflow
# owns rollback once rollout_started is set (even if Wrangler fails after changing traffic).
set -euo pipefail
SITE=${SITE%/}
CONFIG=wrangler.deploy.jsonc
fail() { echo "::error::Worker rollout: $*" >&2; exit 1; }
[[ "$BUILD" =~ ^[0-9a-f]{10}$ ]] || fail 'Candidate client build ID is missing or invalid.'

# Confirm exact allocations, not just the presence of one expected version.
traffic_is() {
  "$WRANGLER" deployments list --json --config "$CONFIG" |
    jq -e --argjson expected "$1" 'max_by(.created_on).versions |
      map([.version_id, .percentage]) | sort == ($expected | sort)' >/dev/null
}
# Cloudflare's read-after-write can lag past the view wait below: `versions deploy`
# still answered 100146 18 s after `versions view` read the id back, and a successful
# deploy was not yet in `deployments list` 2 s later (deploy run 48827611850, three
# attempts). Retry the write only on 100146 while traffic is unchanged; poll a readback.
deploy_versions() {  # <traffic before> <versions deploy arguments...>
  local before=$1 tries=0 out
  shift
  until out=$("$WRANGLER" versions deploy "$@" --config "$CONFIG" --yes 2>&1); do
    printf '%s\n' "$out" >&2
    tries=$((tries + 1))
    [[ "$out" == *'[code: 100146]'* ]] && [ "$tries" -lt 12 ] && traffic_is "$before" || return 1
    sleep 10
  done
  printf '%s\n' "$out"
}
settles() {  # <expected traffic>
  local tries=0
  until traffic_is "$1"; do
    tries=$((tries + 1))
    [ "$tries" -lt 6 ] || return 1
    sleep 10
  done
}
old_only=$(jq -cn --arg old "$PREVIOUS" '[[$old, 100]]')
new_only=$(jq -cn --arg new "$VERSION" '[[$new, 100]]')
traffic_is "$old_only" || fail 'Production traffic changed since the source recheck; not routing the candidate.'

# A just-uploaded version can be missing from Cloudflare's versions API for a few
# seconds; `versions deploy` then fails "could not be found [code: 100146]" (deploy
# runs 48552440090, 48580677983). Wait until it reads back, before any traffic change.
views=0
until "$WRANGLER" versions view "$VERSION" --config "$CONFIG" >/dev/null 2>&1; do
  views=$((views + 1))
  [ "$views" -lt 12 ] || fail "Uploaded version $VERSION is still not readable after $views tries; traffic not changed."
  sleep 10
done

# Cloudflare picks a version per request. Different fingerprinted shells/JS/CSS
# cannot safely share public traffic without cross-version asset routing. Keep that
# candidate at 0% while exercising it explicitly rather than breaking visitors.
old_build=$(curl -fsS --max-time 10 "$SITE/api/health?rollout=$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" |
  jq -er --arg sha "$PRODUCTION_SHA" 'select(.service == "SkipperCast" and .revision == $sha).build | strings' || true)
share=0
if [ "$old_build" = "$BUILD" ]; then share=10; fi
baseline=$((100 - share))
split=$(jq -cn --arg old "$PREVIOUS" --arg new "$VERSION" --argjson share "$share" \
  '[[$old, (100 - $share)], [$new, $share]]')
message="$DEPLOY_SHA run $GITHUB_RUN_ID"

# Set before the write: Wrangler can fail while syncing settings after routing.
echo 'rollout_started=true' >> "$GITHUB_OUTPUT"
deploy_versions "$old_only" "$PREVIOUS@$baseline" "$VERSION@$share" --message "$message smoke" ||
  fail 'Could not route the smoke allocation.'
settles "$split" || fail 'Could not confirm the smoke allocation.'
echo "Smoke allocation: $PREVIOUS@$baseline%, $VERSION@$share%."
sleep 30
SMOKE_VERSION="$VERSION" SMOKE_COMMIT="$DEPLOY_SHA" bash scripts/smoke_test.sh "$SITE" "$BUILD"
traffic_is "$split" || fail 'Traffic changed during smoke; refusing promotion.'
deploy_versions "$split" "$VERSION@100" --message "$message promote" || fail 'Could not promote the candidate.'
# Versions commands do not apply domains, cron or queue consumers as `deploy` did.
"$WRANGLER" triggers deploy --config "$CONFIG"
settles "$new_only" || fail 'Could not confirm the promoted version at 100%.'
SMOKE_COMMIT="$DEPLOY_SHA" bash scripts/smoke_test.sh "$SITE" "$BUILD"
{
  echo '### Worker rollout readback'
  echo "- Smoke allocation: \`$PREVIOUS\` at $baseline%, \`$VERSION\` at $share%."
  echo "- Promoted: \`$VERSION\` at 100%."
  echo "- Served /deploy.json commit (pinned and unpinned smoke): \`$DEPLOY_SHA\`."
} >> "$GITHUB_STEP_SUMMARY"
echo 'deployed=true' >> "$GITHUB_OUTPUT"
