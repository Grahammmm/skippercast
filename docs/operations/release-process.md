# Release process

SkipperCast uses [semantic versions](https://semver.org/) (`MAJOR.MINOR.PATCH`) and git tags `vX.Y.Z`. `main` is always deployable; a release names a tested point on `main` and records what changed for users. Rules for branches and PRs are in [AGENTS.md](../../AGENTS.md).

## When to release

Cut a release after merging a user-facing change (AGENTS.md → Releases), or at least weekly while changes are landing. Patch: fixes only. Minor: new features or data coverage. Major: breaking changes to feeds, exports or accounts.

## Keeping the changelog

Every PR with a user-facing or operational change adds one new file in `docs/changelog.d/`, holding one `- ` line. Name it after the change, in lowercase letters, digits and hyphens. Do not edit [CHANGELOG.md](../../CHANGELOG.md): two open PRs that both add a line there conflict, and GitHub ignores `merge=union`.

- **User-facing notes** are `docs/changelog.d/<slug>.md`: one line per change, written for someone using the app.
- **Pipeline, CI, research and infrastructure notes** are `docs/changelog.d/<slug>.internal.md`.

`python3 scripts/changelog_collect.py --check` checks the notes; CI runs the same check.

## Steps

1. **Bump the version** in one PR titled `Release vX.Y.Z`, from a fresh `main`:
   - `package.json` → `"version"`;
   - `pyproject.toml` → `version`;
   - `src/skippercast/__init__.py` → `__version__`;
   - `server/routes/public.ts` → the `version` reported by `/api/health`.

   `tests/contract/test_versions.py` fails if the first three and the newest CHANGELOG heading disagree.
2. **Cut the changelog** in the same PR: run `python3 scripts/changelog_collect.py`, which moves every note into `## Unreleased` and deletes the note files. Then rename `## Unreleased` to `## X.Y.Z — YYYY-MM-DD`, keep its `### Internal` subsection, and add a new empty `## Unreleased` above it. Check the notes with `python3 scripts/changelog_section.py vX.Y.Z`.
3. **Merge** after CI passes.
4. **Tag the merge commit** (annotated), check the local tag, then push it:

   ```bash
   git fetch origin main
   git tag -a vX.Y.Z origin/main -m "SkipperCast X.Y.Z"
   python3 scripts/changelog_section.py --tagged vX.Y.Z && git push origin vX.Y.Z
   ```

   If the check names notes that were not collected, another PR merged while you cut the release. Delete the local tag (`git tag -d vX.Y.Z`; it was never published). In a new PR run `python3 scripts/changelog_collect.py`, move the lines it added from `## Unreleased` into the `X.Y.Z` section, merge, and repeat this step.

5. **GitHub Release** — [`.github/workflows/release.yml`](../../.github/workflows/release.yml) runs on the tag push, checks that the tagged `package.json` matches the tag and that no changelog note is left uncollected, and creates the release with the CHANGELOG section as notes. For a tag on a commit older than the workflow, run **Actions → Release → Run workflow** with the tag name.
6. **Deploy** — merges to `main` deploy through `Deploy to Cloudflare` (see [Cloudflare](../cloudflare.md)); skippercast.com on ChatGPT Sites is published from the same commit (see [production operations](../production-operations.md)). Confirm the deployed commit is the tagged one.
7. **Post-deploy checks**:
   - `/api/health` reports the new `version` and a new `build`;
   - the map, Forecast and Guide load on a phone-sized browser; `/terms.html`, `/privacy.html`, `/licenses.html`, `/sources.html` load;
   - `/feeds/conditions/latest.json` is fresh (the feed-freshness workflow is green);
   - no new errors in Worker logs.

## Rolling back

Redeploy the previous tag: run the deploy workflow on `vX.Y.(Z-1)` (or check it out and deploy), then open a PR that reverts the faulty change on `main`. Do not delete or move a published tag; fix forward with a new patch release.

## Tagging history

Releases 0.1.0–0.3.0 were made before tagging started. `v0.3.0` belongs on the commit that bumped `package.json` to 0.3.0 (`31d453e`, 2026-09-21); `pyproject.toml` was aligned to 0.3.0 later in `9d57831`.
