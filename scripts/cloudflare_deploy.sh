#!/usr/bin/env bash
# Deploy SkipperCast to its own Cloudflare account (see docs/cloudflare.md).
# Creates the D1 database and R2 buckets on first run, backs up D1, applies
# migrations, then uploads the built Worker and static site with their secrets.
# The gradual workflow routes and smoke-tests that version and rolls back on failure.
# Requires CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID; run after `pnpm build`.
set -euo pipefail
export WRANGLER="${WRANGLER:-$PWD/scripts/deploy-tools/node_modules/.bin/wrangler}"
DB_NAME=skippercast
BUCKET=${R2_BUCKET:-skippercast-feeds}
BACKUP_BUCKET=${R2_BACKUP_BUCKET:-skippercast-backups}   # private; never bound to the Worker
CONFIG=wrangler.deploy.jsonc   # generated; gitignored

if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] || [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
  echo "Cloudflare is not configured (CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID); nothing to deploy."
  exit 0
fi

if [ ! -x "$WRANGLER" ]; then
  echo "Install the locked CLI in scripts/deploy-tools before deployment." >&2
  exit 1
fi

# All temporary data belongs to this invocation, including files created by child processes.
umask 077
stage_dir=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/skippercast-deploy.XXXXXXXXXX")
push_file="$stage_dir/vapid.json"
bundle="$stage_dir/cloudflare-secrets.json"
backup="$stage_dir/d1.sql"
upload_output="$stage_dir/upload.json"
cleanup_deploy_files() {
  rm -f -- "$push_file" "$bundle" "$backup" "$upload_output"
  rmdir -- "$stage_dir"
}
trap cleanup_deploy_files EXIT

# Web Push cannot work without the VAPID pair. GitHub secrets win when set; otherwise the
# pair lives in the private backup bucket (secrets/vapid.json): the first deploy generates
# it there and every later deploy reads it back, so pushes are always signed with the same
# key and existing subscriptions stay valid. Rotation: docs/operations/runbooks/secrets-rotation.md.
# The check runs before any deploy step, so a malformed key stops the job without a rollback.

# Use the same version ID whose commit passed the controller's production recheck.
previous_version=${PRODUCTION_VERSION:-}
[[ "$previous_version" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || {
  echo '::error::No verified previous Worker version; refusing gradual deploy.' >&2
  exit 1
}
if [ -z "${VAPID_PUBLIC_KEY:-}" ] || [ -z "${VAPID_PRIVATE_KEY:-}" ]; then
  # Only a missing object may generate a new pair: any other failure (auth, outage,
  # rate limit) stops the deploy, because overwriting the stored pair would silently
  # invalidate every push subscription.
  if get_out=$("$WRANGLER" r2 object get "$BACKUP_BUCKET/secrets/vapid.json" --file "$push_file" --remote 2>&1) && [ -s "$push_file" ]; then
    echo "Web Push keys read from r2://$BACKUP_BUCKET/secrets/vapid.json."
  else
    if [ -s "$push_file" ] || ! echo "$get_out" | grep -qiE "does not exist|not found|no such (key|bucket)|10007"; then
      echo "$get_out"; echo "::error::Could not read r2://$BACKUP_BUCKET/secrets/vapid.json (not a missing object); refusing to generate a new pair over it"; exit 1
    fi
    if ! out=$("$WRANGLER" r2 bucket create "$BACKUP_BUCKET" 2>&1); then
      echo "$out" | grep -qi "already exist" || { echo "$out"; echo "::error::Could not create R2 bucket $BACKUP_BUCKET"; exit 1; }
    fi
    node --input-type=module -e "const k=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign']);const b=u=>Buffer.from(u).toString('base64url');console.log(JSON.stringify({VAPID_PUBLIC_KEY:b(await crypto.subtle.exportKey('raw',k.publicKey)),VAPID_PRIVATE_KEY:(await crypto.subtle.exportKey('jwk',k.privateKey)).d}))" > "$push_file"
    "$WRANGLER" r2 object put "$BACKUP_BUCKET/secrets/vapid.json" --file "$push_file" --remote >/dev/null
    echo "Web Push keys generated and saved to r2://$BACKUP_BUCKET/secrets/vapid.json."
  fi
  VAPID_PUBLIC_KEY=$(jq -er '.VAPID_PUBLIC_KEY | strings' "$push_file")
  VAPID_PRIVATE_KEY=$(jq -er '.VAPID_PRIVATE_KEY | strings' "$push_file")
  export VAPID_PUBLIC_KEY VAPID_PRIVATE_KEY
  rm -f "$push_file"
  # Not GitHub secrets, so Actions would not mask them in logs on its own (the
  # runner consumes these lines; they are emitted only under Actions).
  if [ "${GITHUB_ACTIONS:-}" = true ]; then echo "::add-mask::$VAPID_PRIVATE_KEY"; echo "::add-mask::$VAPID_PUBLIC_KEY"; fi
fi
case "${#VAPID_PUBLIC_KEY}:${#VAPID_PRIVATE_KEY}" in 87:43) ;; *) echo "VAPID keys have the wrong length (expected 87 and 43 base64url characters)" >&2; exit 1;; esac

db_id() { "$WRANGLER" d1 list --json 2>/dev/null | python3 -c "
import json,sys
rows=json.load(sys.stdin)
print(next((r.get('uuid') or r.get('database_id') for r in rows if r.get('name')=='$DB_NAME'),''))"; }

id=$(db_id)
if [ -z "$id" ]; then
  echo "Creating D1 database $DB_NAME"
  "$WRANGLER" d1 create "$DB_NAME" >/dev/null
  id=$(db_id)
fi
[ -n "$id" ] || { echo "::error::Could not find or create D1 database $DB_NAME"; exit 1; }

# Creating an existing bucket fails with "already exists", which is fine.
if ! out=$("$WRANGLER" r2 bucket create "$BUCKET" 2>&1); then
  echo "$out" | grep -qi "already exist" || { echo "$out"; echo "::error::Could not create R2 bucket $BUCKET"; exit 1; }
else
  echo "Created R2 bucket $BUCKET"
fi
# Retention backstops (run manifests 7 days, history and verification archive after
# the pipeline's own pruning). Idempotent: `lifecycle set` replaces the whole rule set.
if ! python3 scripts/r2_lifecycle.py --bucket "$BUCKET"; then
  echo "::warning title=R2 lifecycle::rules not applied to $BUCKET; feeds are unaffected (see docs/cloudflare.md)"
fi

# Trip-check queues (ENABLE_QUEUES=true repository variable; docs/cloudflare.md).
# Created before the deploy that binds them; `queues info` makes this idempotent.
if [ "${ENABLE_QUEUES:-}" = "true" ]; then
  for queue in skippercast-trip-checks-dlq skippercast-trip-checks; do
    if "$WRANGLER" queues info "$queue" >/dev/null 2>&1; then continue; fi
    if ! out=$("$WRANGLER" queues create "$queue" 2>&1); then
      echo "$out" | grep -qiE "already (exist|taken)" || { echo "$out"; echo "::error::Could not create queue $queue (Queues needs the Workers plan to allow it; see docs/cloudflare.md)"; exit 1; }
    else
      echo "Created queue $queue"
    fi
  done
fi

# Text Advisor bindings (ENABLE_ADVISOR=true repository variable; docs/plans/text-advisor/).
# The private media bucket and the queue pair exist before the deploy that binds
# them; both steps are idempotent like the ones above.
if [ "${ENABLE_ADVISOR:-}" = "true" ]; then
  if ! out=$("$WRANGLER" r2 bucket create skippercast-advisor-media 2>&1); then
    echo "$out" | grep -qi "already exist" || { echo "$out"; echo "::error::Could not create R2 bucket skippercast-advisor-media"; exit 1; }
  else
    echo "Created R2 bucket skippercast-advisor-media"
  fi
  for queue in skippercast-advisor-dlq skippercast-advisor; do
    if "$WRANGLER" queues info "$queue" >/dev/null 2>&1; then continue; fi
    if ! out=$("$WRANGLER" queues create "$queue" 2>&1); then
      echo "$out" | grep -qiE "already (exist|taken)" || { echo "$out"; echo "::error::Could not create queue $queue (Queues needs the Workers plan to allow it; see docs/cloudflare.md)"; exit 1; }
    else
      echo "Created queue $queue"
    fi
  done
fi

# CUSTOM_DOMAINS (repository variable, e.g. "skippercast.com,www.skippercast.com")
# attaches those hosts as Worker custom domains; unset means workers.dev only.
# The zone must already be active on this Cloudflare account (docs/cloudflare.md).
# ENABLE_QUEUES / ENABLE_ANALYTICS / ENABLE_ADVISOR ("true") add the optional bindings; the script reads them
# from the environment, and with ENABLE_ADVISOR also copies TEXT_ADVISOR_ENABLED, BLUEBUBBLES_PRIVATE_API and
# ADVISOR_* into the Worker's vars. FLEET_ENABLED, FLEET_MAP_ENABLED and FLEET_PUBLIC_HEAT_ENABLED (charter fleet switches, no bindings) are copied whenever set.
node scripts/wrangler_config.mjs "$id" "$BUCKET" "$CONFIG" "${CUSTOM_DOMAINS:-}"

# Before touching the schema, keep a way back. D1 Time Travel can restore to any
# minute in its retention window; the bookmark below marks this exact point. A
# full export also goes to the private backup bucket. Never to a workflow
# artifact: the repository is public and the export holds users' trips and push
# endpoints.
bookmark=$("$WRANGLER" d1 time-travel info "$DB_NAME" --json --config "$CONFIG" 2>/dev/null | python3 -c "import json,sys;print(json.load(sys.stdin).get('bookmark',''))" || true)
echo "D1 restore bookmark before migrations: ${bookmark:-unavailable}"
if ! out=$("$WRANGLER" r2 bucket create "$BACKUP_BUCKET" 2>&1); then
  echo "$out" | grep -qi "already exist" || { echo "$out"; echo "::error::Could not create R2 bucket $BACKUP_BUCKET"; exit 1; }
fi
# The exports expire D1_EXPORT_DAYS after upload (lifecycle rule on d1/ only), so an
# erased account or a row past its retention period leaves the backups within that time.
if ! python3 scripts/r2_lifecycle.py --backups --bucket "$BACKUP_BUCKET"; then
  echo "::warning title=R2 lifecycle::backup export expiry not applied to $BACKUP_BUCKET (see docs/operations/runbooks/d1-restore.md)"
fi
stamp=$(date -u +%Y%m%dT%H%M%SZ)
# Wrangler can print a signed export URL on either stream. Never forward or
# persist its diagnostics in Actions; log only the failed stage.
if ! "$WRANGLER" d1 export "$DB_NAME" --remote --output "$backup" --config "$CONFIG" >/dev/null 2>&1; then
  rm -f "$backup"
  echo '::error::D1 backup export failed; migrations not started' >&2
  exit 1
fi
if ! "$WRANGLER" r2 object put "$BACKUP_BUCKET/d1/$stamp-${DEPLOY_SHA:-${GITHUB_SHA:-local}}.sql" --file "$backup" --remote --config "$CONFIG" >/dev/null 2>&1; then
  rm -f "$backup"
  echo '::error::D1 backup upload failed; migrations not started' >&2
  exit 1
fi
rm -f "$backup"
echo 'D1 backup saved to the private backup bucket.'

"$WRANGLER" d1 migrations apply "$DB_NAME" --remote --config "$CONFIG"

echo "Live Worker version before this deploy: ${previous_version:-none}"
if [ -n "${GITHUB_OUTPUT:-}" ] && [ -n "$previous_version" ]; then echo "previous_version=$previous_version" >> "$GITHUB_OUTPUT"; fi
# The build id this deploy serves (pages are NAME.<build>.html), for checking a rollback took effect.
build=""
for page in dist/client/*.html; do
  if [[ "$page" =~ \.([0-9a-f]{10})\.html$ ]]; then build=${BASH_REMATCH[1]}; break; fi
done
if [ -n "${GITHUB_OUTPUT:-}" ] && [ -n "$build" ]; then echo "build=$build" >> "$GITHUB_OUTPUT"; fi
# Secrets uploaded to the Worker; optional ones only when provided to this job.
python3 - <<'PY' > "$bundle"
import json, os
secrets = {name: os.environ[source] for name, source in [
    ('VAPID_PUBLIC_KEY', 'VAPID_PUBLIC_KEY'),         # Web Push (trip alerts)
    ('VAPID_PRIVATE_KEY', 'VAPID_PRIVATE_KEY'),
    ('ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY'),       # AI boat lookup
    ('GITHUB_TOKEN', 'WATCHDOG_GITHUB_TOKEN'),        # cron watchdog restarts the live refresh
    ('EXTRA_ORIGINS', 'EXTRA_ORIGINS'),               # e.g. https://skippercast.<you>.workers.dev
    # Text Advisor phone-number key (docs/plans/text-advisor/02-data-model.md). The source is
    # SECRET_-prefixed because scripts/wrangler_config.mjs copies ADVISOR_* environment names
    # into the Worker's plain vars and refuses secret names there.
    ('ADVISOR_PHONE_KEY', 'SECRET_ADVISOR_PHONE_KEY'),
    # Fishing friend private preview invite: set, it keeps the web chat invite-only and every other advisor
    # surface dark (docs/operations/runbooks/advisor-private-preview.md). Uploaded with the version, so the
    # deployed version carries it before any switch-on deploy.
    ('ADVISOR_WEB_INVITE', 'SECRET_ADVISOR_WEB_INVITE'),
    # Text Advisor Mac relay (BlueBubbles behind a Cloudflare Tunnel + Access service token) and
    # the secret path segment of its webhook; runbook: docs/operations/runbooks/advisor-relay-setup.md.
    ('ADVISOR_WEBHOOK_TOKEN', 'SECRET_ADVISOR_WEBHOOK_TOKEN'),
    ('BLUEBUBBLES_URL', 'BLUEBUBBLES_URL'),
    ('BLUEBUBBLES_PASSWORD', 'BLUEBUBBLES_PASSWORD'),
    ('CF_ACCESS_CLIENT_ID', 'CF_ACCESS_CLIENT_ID'),
    ('CF_ACCESS_CLIENT_SECRET', 'CF_ACCESS_CLIENT_SECRET'),
    # TA-C2: Twilio (SMS/MMS after a port; runbook: docs/operations/runbooks/advisor-port-to-twilio.md).
    # TWILIO_FROM stays unset until the port completes.
    ('TWILIO_ACCOUNT_SID', 'TWILIO_ACCOUNT_SID'),
    ('TWILIO_AUTH_TOKEN', 'TWILIO_AUTH_TOKEN'),
    ('TWILIO_FROM', 'TWILIO_FROM'),
    # TA-W4: the admin funnel reads Analytics Engine through the SQL API (Account Analytics: Read).
    ('CF_ANALYTICS_TOKEN', 'CF_ANALYTICS_TOKEN'),
    # TA-S0: Meta Graph API for Instagram and the Facebook Page (docs/plans/text-advisor/09-social.md
    # § Setup; scripts/advisor/meta-token.mjs prints the Page id, Page token and IG user id). The
    # Facebook-Login Page token does not expire; META_IG_TOKEN (Instagram Login) is not used.
    ('META_APP_ID', 'META_APP_ID'),
    ('META_APP_SECRET', 'META_APP_SECRET'),
    ('META_VERIFY_TOKEN', 'META_VERIFY_TOKEN'),
    ('META_IG_USER_ID', 'META_IG_USER_ID'),
    ('META_PAGE_ID', 'META_PAGE_ID'),
    ('META_PAGE_TOKEN', 'META_PAGE_TOKEN'),
    # TA-V2: the Hermes vision provider (docs/plans/text-advisor/07-vision.md § Hand-off to Hermes).
    # Optional: without HERMES_VISION_URL the vision chain runs on Claude alone.
    ('HERMES_VISION_URL', 'HERMES_VISION_URL'),
    ('HERMES_VISION_TOKEN', 'HERMES_VISION_TOKEN'),
] if os.environ.get(source)}
# The SQL API's account, only alongside the token that reads it.
if secrets.get('CF_ANALYTICS_TOKEN') and os.environ.get('CLOUDFLARE_ACCOUNT_ID'):
    secrets['CLOUDFLARE_ACCOUNT_ID'] = os.environ['CLOUDFLARE_ACCOUNT_ID']
print(json.dumps(secrets))
PY
: > "$upload_output"
WRANGLER_OUTPUT_FILE_PATH="$upload_output" "$WRANGLER" versions upload --config "$CONFIG" \
  --secrets-file "$bundle" --message "${DEPLOY_SHA:-${GITHUB_SHA:-local}} run ${GITHUB_RUN_ID:-local}"
version=$(jq -ers '[.[] | select(.type == "version-upload" and .version == 1 and .worker_name == "skippercast")] |
  select(length == 1) | .[0].version_id | strings | select(test("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$"))' "$upload_output")
[[ "$version" != "$previous_version" ]]
echo "version=$version" >> "$GITHUB_OUTPUT"
echo "Uploaded Worker version $version (no traffic sent yet)."
