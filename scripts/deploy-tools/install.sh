#!/usr/bin/env bash
# Run in a credential-free step from the workflow revision, after the web build.
set -euo pipefail
tools=$(dirname "$(realpath "$0")")
npm ci --prefix "$tools" --ignore-scripts --no-audit --no-fund
cli="$tools/node_modules/.bin/wrangler"
test -x "$cli"

# The controller can select a checked ancestor with the old npx invocation.
# Resolve it locally, including imports run from a temporary working directory.
# A different version or a conflicting install must stop without a download.
if [[ ! -f "$GITHUB_WORKSPACE/scripts/deploy-tools/package.json" ]]; then
  modules="$GITHUB_WORKSPACE/node_modules"
  mkdir -p "$modules/.bin"
  ln -sT "$tools/node_modules/wrangler" "$modules/wrangler"
  ln -sT "$cli" "$modules/.bin/wrangler"
  temp=$(mktemp -d "$tools/tmp.XXXXXXXX")
  echo "TMPDIR=$temp" >> "$GITHUB_ENV"
fi
cache=$(mktemp -d "$RUNNER_TEMP/npm-offline.XXXXXXXX")
{
  echo "WRANGLER=$cli"
  echo "npm_config_offline=true"
  echo "npm_config_cache=$cache"
} >> "$GITHUB_ENV"
