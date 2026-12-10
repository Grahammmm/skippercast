#!/bin/sh
# Make sure apt can see the Ubuntu archive before `playwright install --with-deps chromium`.
#
# Some GitHub-hosted VMs start a job with no Ubuntu archive in apt's sources: apt-get update
# then fetches only packages.microsoft.com and Playwright's font packages are "Unable to locate"
# (fonts-unifont, xfonts-cyrillic, ...; exit 100). Healthy VMs from the same image list
# archive.ubuntu.com in the same step. Seen on 8 CI runs 12-09..12-10 (e.g. 48548166825 e2e (4)).
#
# If fonts-unifont has no install candidate, add the Ubuntu archive for this release and
# update again; fail with the apt sources printed if it is still missing.
# APT_ROOT (tests only) prefixes every file path; SUDO defaults to sudo.
set -eu
root="${APT_ROOT:-}"
sudo_cmd="${SUDO-sudo}"
probe=fonts-unifont

# shellcheck disable=SC1091
id=$(. "$root/etc/os-release" && echo "${ID:-}")
codename=$(. "$root/etc/os-release" && echo "${VERSION_CODENAME:-}")
if [ "$id" != ubuntu ] || [ -z "$codename" ]; then
  echo "apt source check: not Ubuntu (ID=$id), nothing to do"
  exit 0
fi

has_candidate() {
  apt-cache policy "$probe" 2>/dev/null | grep -Eq 'Candidate: [^(]'
}

$sudo_cmd apt-get update -qq
if has_candidate; then
  echo "apt source check: $probe has a candidate; Ubuntu archive present"
  exit 0
fi

echo "::warning::apt has no candidate for $probe (no Ubuntu archive in sources); adding archive.ubuntu.com for $codename"
ls -l "$root/etc/apt/sources.list" "$root/etc/apt/sources.list.d" 2>&1 || true
keyring="$root/usr/share/keyrings/ubuntu-archive-keyring.gpg"
signed=""
if [ -f "$keyring" ]; then
  signed="Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg"
fi
printf 'Types: deb\nURIs: http://archive.ubuntu.com/ubuntu\nSuites: %s %s-updates %s-security\nComponents: main universe\n%s\n' \
  "$codename" "$codename" "$codename" "$signed" \
  | $sudo_cmd tee "$root/etc/apt/sources.list.d/ci-ubuntu-archive.sources" >/dev/null
$sudo_cmd apt-get update -qq
if has_candidate; then
  echo "apt source check: $probe has a candidate after adding the Ubuntu archive"
  exit 0
fi
echo "::error::apt still has no candidate for $probe after adding the Ubuntu archive"
cat "$root/etc/apt/sources.list.d/"*.sources 2>&1 || true
exit 1
