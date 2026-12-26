#!/usr/bin/env bash
# Publish a feed directory to its git branch as ONE parentless commit, so the
# `conditions`, `data` and `forecasts` branches never accumulate history.
#
#   scripts/publish_branch_snapshot.sh --load <branch> <dir>
#       Make <dir> hold exactly what <branch> on origin holds now: a detached
#       worktree of the published commit, or an empty repository when the branch
#       does not exist yet. Re-running it after someone else published re-bases
#       <dir> on their commit (and discards local changes), but only in a <dir>
#       that --load made here from this checkout; any other is refused intact.
#       When HEAD matches origin, refuse local changes and leave the directory
#       intact.
#
#   scripts/publish_branch_snapshot.sh <branch> <dir> <message>
#       Commit everything in <dir> (git add -A: the directory IS the snapshot)
#       as a commit with no parent and force-push it with a lease on the commit
#       <dir> was loaded from. If another job published in between, the push is
#       refused and this exits 1; nothing is overwritten. Unchanged content is
#       not re-published. Afterwards <dir>'s HEAD is the published commit, which
#       is what publish_branch_r2.sh mirrors to R2.
#
# Run from the repository root; <dir> pushes to the root checkout's origin.
set -euo pipefail

bot_identity() {
  export GIT_AUTHOR_NAME='github-actions[bot]' GIT_AUTHOR_EMAIL='41898282+github-actions[bot]@users.noreply.github.com'
  export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
}

own_repo() {  # <dir> must be its own repository or worktree, never a folder inside this checkout
  [ "$(git -C "$1" rev-parse --show-toplevel 2>/dev/null)" = "$(cd "$1" && pwd -P)" ] || {
    echo "::error title=Feed branch::$1 is not a published-feed repository" >&2; return 1; }
}

# A reload wipes <dir>, so it needs proof that this checkout made it. --load writes one line, "<branch> <random id>
# <real path>", in the git directory of <dir> and in this checkout's own. A folder of another checkout that was moved
# or linked here brings its own line along, and that line is not in this checkout's list.
made_note() { printf '%s/feed-staging\n' "$(git -C "$1" rev-parse --absolute-git-dir)"; }

note_made() {  # <branch> <dir>
  local line
  line="$1 $(head -c 16 /dev/urandom | git hash-object --stdin) $(cd "$2" && pwd -P)"
  printf '%s\n' "$line" >> "$(made_note .)"
  printf '%s\n' "$line" > "$(made_note "$2")"
}

made_here() {  # <branch> <dir>
  local line list
  list=$(made_note .)
  if [ ! -L "$2" ] && line=$(cat "$(made_note "$2")" 2>/dev/null) && [ "${line%% *}" = "$1" ] &&
    [ "${line#* * }" = "$(cd "$2" && pwd -P)" ] && grep -qxF -- "$line" "$list" 2>/dev/null; then
    return 0
  fi
  echo "::error title=Feed branch::$2 was not made by this checkout for $1; left as it is. Move it away before retrying" >&2
  return 1
}

remote_head() {  # sha of origin's <branch>, or empty when it does not exist
  git ls-remote origin "refs/heads/$1" | cut -f1
}

load() {
  local branch=$1 dir=$2 ignored='' remote current status
  remote=$(remote_head "$branch")
  if [ -d "$dir" ]; then
    own_repo "$dir"
    current=$(git -C "$dir" rev-parse -q --verify HEAD || true)
    if [ "$current" = "$remote" ]; then
      # A folder from elsewhere must not hold ignored files either: a publisher deletes what is not in its own output.
      made_here "$branch" "$dir" 2>/dev/null || ignored=--ignored
      status=$(git -C "$dir" status --porcelain=v1 --untracked-files=all $ignored) || return 1
      [ -z "$status" ] || {
        echo "::error title=Feed branch::$dir is dirty; use a fresh staging directory or resolve local changes before retrying" >&2
        return 1
      }
      return 0
    fi
    [ -n "$remote" ] || { echo "::error title=Feed branch::$branch vanished from origin; $dir still holds ${current:0:12}" >&2; return 1; }
    made_here "$branch" "$dir"
    echo "::warning title=Feed branch::$branch moved on origin (${current:0:12} -> ${remote:0:12}); reloading $dir"
    git -C "$dir" fetch -q --no-auto-maintenance --depth=1 origin "refs/heads/$branch"
    git -C "$dir" checkout -q -f --detach FETCH_HEAD
    git -C "$dir" clean -q -fdx
    return 0
  fi
  if [ -n "$remote" ]; then
    # No background maintenance: recent git prunes worktrees in it, also the one the next command is just making.
    git fetch -q --no-auto-maintenance --depth=1 origin "refs/heads/$branch"
    # Runner cleanup may remove the directory but leave its Git registration.
    # One --force reclaims only this missing path; locked worktrees still fail.
    # Do not prune unrelated worktrees used by other jobs or agent chats.
    git worktree add -q --detach --force "$dir" FETCH_HEAD
  else
    mkdir -p "$dir"
    git -C "$dir" init -q -b "$branch"
    git -C "$dir" remote add origin "$(git remote get-url origin)"
    local header
    header=$(git config --get http.https://github.com/.extraheader || true)
    if [ -n "$header" ]; then git -C "$dir" config http.https://github.com/.extraheader "$header"; fi
  fi
  note_made "$branch" "$dir"
}

publish() {
  local branch=$1 dir=$2 message=$3 base tree commit
  own_repo "$dir"
  base=$(git -C "$dir" rev-parse -q --verify HEAD || true)
  git -C "$dir" add -A
  tree=$(git -C "$dir" write-tree)
  if [ -n "$base" ] && [ "$tree" = "$(git -C "$dir" rev-parse "$base^{tree}")" ]; then
    echo "$branch unchanged; not re-published."
    return 0
  fi
  bot_identity
  commit=$(git -C "$dir" commit-tree "$tree" -m "$message")
  # The lease names the commit this snapshot was built on (empty: the branch must
  # not exist yet), so a concurrent publish is refused instead of replaced.
  if ! git -C "$dir" push -q --force-with-lease="refs/heads/$branch:$base" origin "$commit:refs/heads/$branch"; then
    echo "::error title=Feed branch::$branch changed on origin since ${base:0:12}; not overwritten" >&2
    return 1
  fi
  git -C "$dir" reset -q --soft "$commit"
  echo "Published $branch as single commit ${commit:0:12}."
}

if [ "${1:-}" = "--load" ]; then
  [ $# -eq 3 ] || { echo "usage: $0 --load <branch> <dir>" >&2; exit 2; }
  load "$2" "$3"
else
  [ $# -eq 3 ] || { echo "usage: $0 <branch> <dir> <message>" >&2; exit 2; }
  publish "$1" "$2" "$3"
fi
