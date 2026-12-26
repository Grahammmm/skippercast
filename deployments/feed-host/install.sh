#!/usr/bin/env bash
# Install, update or remove the forecast build on this computer, for the account that runs this script. No root needed.
#
#   deployments/feed-host/install.sh          install, or bring an installed one to this checkout
#   deployments/feed-host/install.sh --undo   stop it and put back what was there before
#
# The first run writes an empty settings file and stops: fill it in, then run this again. Stopping the build here is safe:
# after a quarter hour of silence the site lets the other computer build (server/feed-lease.ts).
set -euo pipefail

checkout=$(cd "$(dirname "$0")/../.." && pwd -P)
here=$checkout/deployments/feed-host
name=skippercast-feed-host.service
config=${XDG_CONFIG_HOME:-$HOME/.config}
unit=$config/systemd/user/$name
settings=$config/skippercast/feed-host.env
venv=$checkout/var/feed-host-venv

if [ "${1:-}" = --undo ]; then
  if [ ! -f "$unit" ]; then echo "Not installed: there is no $unit."; exit 0; fi
  systemctl --user disable --now "$name"
  if [ -f "$unit.before" ]; then mv "$unit.before" "$unit"; else rm "$unit"; fi
  systemctl --user daemon-reload
  if [ -f "$unit" ]; then
    systemctl --user enable --now "$name"
    echo "The version from before runs again."
  else
    echo "Removed. The settings are still in $settings."
  fi
  exit 0
fi
[ $# -eq 0 ] || { echo "usage: $0 [--undo]" >&2; exit 2; }

for tool in python3.13 node rsync systemctl; do
  command -v "$tool" >/dev/null || { echo "Missing: $tool. Nothing was changed." >&2; exit 1; }
done
if [ ! -f "$settings" ]; then
  mkdir -p "$(dirname "$settings")"
  (umask 077; cp "$here/feed-host.env.example" "$settings"; chmod 600 "$settings")
  echo "Fill in $settings, then run this again."
  exit 1
fi
if [ "$(stat -c %a "$settings")" != 600 ]; then echo "$settings must be readable by you alone (chmod 600). Nothing was changed." >&2; exit 1; fi
if ! grep -Eq '^FEED_HOST_NAME=[a-z][a-z0-9]*$' "$settings"; then echo "FEED_HOST_NAME in $settings is empty or not a plain name. Nothing was changed." >&2; exit 1; fi

[ -x "$venv/bin/python" ] || python3.13 -m venv "$venv"
"$venv/bin/python" -m pip install --require-hashes --only-binary=:all: -r "$checkout/requirements/forecast-tiles.lock"

mkdir -p "$(dirname "$unit")"
new=$(mktemp "$unit.XXXXXX")
sed -e "s|@CHECKOUT@|$checkout|g" -e "s|@VENV@|$venv|g" -e "s|@SETTINGS@|$settings|g" -e "s|@NODE@|$(dirname "$(command -v node)")|g" "$here/$name" > "$new"
if [ -f "$unit" ] && ! cmp -s "$unit" "$new"; then cp "$unit" "$unit.before"; fi
mv "$new" "$unit"
systemctl --user daemon-reload
systemctl --user enable "$name"
systemctl --user restart "$name"
echo "Installed from $checkout. Log: journalctl --user -u $name"
if [ "$(loginctl show-user "$(id -un)" --property=Linger --value 2>/dev/null || true)" != yes ]; then
  echo "It stops when you log out. An administrator can change that once: loginctl enable-linger $(id -un)"
fi
