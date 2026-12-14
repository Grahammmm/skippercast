# Reviewed relief releases

`catalog/relief/<region>.json` is the public, repo-authenticated pointer to a
reviewed regional relief archive. Its contract is `pointer.schema.json`
(JSON Schema Draft 2020-12). Do not add a pointer manually or commit local
release artifacts, QA packs, approvals, private inputs, or absolute paths here.
This directory does not itself enable a region in production.

Add the region to `catalog/stage-regions.json` in a data-only PR before
building its first release or dispatching its preview. The protected-branch
controller reads its own copy of that declaration to select the preview target
(`central` or `morro`) and contour mode (`fit-whole-line` or `none`). The region
must already have `regions/<id>/region.json`. For `none`, an existing trusted
pointer must explicitly have `style.contours: null`; no pointer is required for
a first release. A candidate cannot admit itself. To switch a terrain-only
region to contours, review the declaration change before the contour data PR.
The declaration changes neither approval of the release bytes nor the
production publish gate.

## Build and review locally (R6–R8)

Run from the pinned source checkout with the existing `survey` or `publish`
extra (for JSON Schema validation). Paths in the release and envelope are POSIX
and relative to `OUT/<region>`, not to the manifest containing them.

1. Build the inventory JSON from the current producer receipts (no hand edits, no copies):

   ```sh
   python scripts/relief/region.py digests --out OUT --region ID
   python scripts/relief/region.py inventory --out OUT --region ID
   ```

   `OUT/ID/inventory/manifest.json` has `region`, `bounds: [west, south, east, north]`
   (WGS84, clipped to `regions/<region>/region.json`), `minzoom`, `maxzoom`,
   `sources`, `detail_summary`, `native_support_by_zoom`, and `layer_paths`.
   The metadata has the same fields and types as the pointer: sources retain
   catalog IDs, labels, credits, dates, datum and rights; `detail_summary`
   contains the transparent-nodata mask and depth bands; per-zoom support comes
   from the layer producers. Neither a source label nor a nominal spacing
   can certify a cell. The QA stage checks the emitted spatial evidence.
   Use only sources with `rights_class: "public"` and a matching approved
   catalog row with `rights.public_display: "allowed"` and matching licence.
   Pending CSUMB rows are not public; MBARI is always excluded.
2. Each producer owns its own leaf: the archive is `layers/public/tiles/relief.pmtiles`
   (tiles), the digest index `layers/public/relief.digests/` (digests) and the zone
   layers `layers/public/zone/` (zone). The inventory lists every file of those
   leaves except the tiles coverage sidecar. Depth contours (`layers/contours/`) are
   not part of the relief release; they ship through the repository contour channel.
   Pass the current producer receipts and the inventory receipt (repeat `--upstream`):

   ```sh
   python scripts/relief/region.py package --out OUT --region ID --manifest OUT/ID/inventory/manifest.json \
       --upstream tiles:public --upstream digests --upstream zone:public --upstream inventory
   ```

   With `--upstream inventory`, package refuses a manifest that is not the
   inventory stage's current output.
   This writes `OUT/ID/release/<gen>/release.json` (`sc-relief-release/1`), where
   `<gen>` is the package receipt's generation. It includes the exact sorted
   inventory of `{path, sha256, bytes}`, the producing `code_sha`, zooms, bounds,
   the source and detail metadata, `private: false`, and `NOT FOR NAVIGATION`.
   There is no QA path or hash in the release. QA can run before the digest
   producer is installed; such a release cannot produce a public pointer.
3. The QA stage writes `OUT/ID/qa/<gen>/qa.json` and its stage receipt. A passing
   report must include `status: "PASS"` and `release_sha256` equal to the SHA-256
   of the exact on-disk release JSON bytes. With current package and QA receipts:

   ```sh
   python scripts/relief/region.py envelope --out OUT --region ID --generation GEN
   ```

   This writes `OUT/ID/review/<gen>/envelope.json` (`sc-relief-envelope/1`), with
   region, release generation, `release` and `qa` `{path, sha256}` records and
   the exact layer list from `release.json`. `package` and `envelope` write
   `stages/package.json` and `stages/envelope.json` respectively. The latter has
   its own receipt generation; `review/<gen>/` uses the **package** generation.

## Check the approval, then prepare the pointer (R9–R10)

The first real release is **HELD** for attended authorization. On the region's
`[R8 HANDOFF] <region>` card, the attended operator (`astra-orchestrator`) must
authenticate the region's designated R8 verifier card: it must be assigned to
`codex-reviewer`, be done, and have the exact verdict line
`APPROVED release <region> envelope=<sha256>` for the current envelope. Only then
may the trusted `approval_from_queue` callable return that generation's
`review/<generation>/approval.json` to `prepare_release`. No automated issuer
is installed by STAGE. The scope input is the installed, operator-owned
`RELIEF-PUBLISH-SCOPE` file; release labels, copied verdicts, arbitrary paths
and upload receipts are not approval sources.

`skippercast.relief.envelope.verify_chain(approval_path, envelope_path)` returns a
`VerifiedRelease` (region directory, envelope hash, release hash and validated
release document) or raises `ReleaseError`. It rehashes the actual envelope, QA,
release and every listed layer file, checks layer sizes and verifies that the
release and QA still describe the approved generation. This is byte binding,
not reviewer authentication or permission to upload. The trusted caller must
authenticate the reviewer; the planner separately checks the operator's scope.

`skippercast.relief.envelope.build_pointer(approval_path, envelope_path,
previous=old_pointer)` makes a schema-validated candidate dictionary. It does not
write to the repo or upload. `sha256` and `bytes` identify the whole relief archive
at `tiles/relief/<region>/<sha256>.pmtiles`; `digest_root_sha256` is the hash of the
index root layer (never inferred from the archive header). `release_sha256`
and `envelope_sha256` refer to the actual JSON bytes. `previous` is `null` for a
first pointer, otherwise the previous same-region pointer's `generation`,
`release_sha256`, `envelope_sha256` and archive `sha256`. It is rollback lineage,
not an automatic fallback; the full previous pointer is preserved in git.

## STAGE and activate in this order

1. Stage only the checked PMTiles archive, digest root and digest chunks as
   same-repository GitHub release assets. Do not attach the private review chain.
2. Review and merge the pointer PR. The approved pointer in the selected `main`
   commit, not the GitHub release, authorizes hosted copy.
3. The hosted `stage_relief` job verifies the staged bytes, copies missing
   objects to R2 without overwriting existing keys, and checks SHA-256 and size
   by reading every object back in full.
4. Only after STAGE succeeds may deployment serve that exact selected commit.
   Manual deploy is read-back only and cannot activate missing R2 objects.

### Lead-operated Central transport (AGE-458)

For a first Central whole-line contour preview, prepare the data-only overlay
and boxed draft assets locally from the completed regional build. Use a clean
checkout at the freshly fetched protected `main` SHA and the envelope digest
recorded by the producer, not a digest inferred from a replacement file:

```sh
git fetch origin main
python scripts/relief/prepare_first_central_preview.py --base BASE_SHA --region ID \
    --envelope OUT/ID/review/GEN/envelope.json --envelope-sha256 ENVELOPE_SHA \
    --out NEW_PRIVATE_DIR
```

`assembly.json` lists the six files under `overlay/` and the hashes of the
objects under `draft-assets/`. Keep the whole directory private; the CLI never
pushes a candidate, uploads assets, grants R8, or authorizes production. The
pointer's schema literal `reviewed` is not an approval. Use the existing
candidate and preview controls for the next step. Undo local preparation by
moving only the new output directory aside; to undo the code, revert its PR.

Each Central region has its own preview Worker (`skippercast-central-<region>-stage`)
and feeds bucket (`skippercast-feeds-central-<region>-stage`). Use the region's Worker
origin and reconcile custody for that region before dispatching
`central-stage-preview.yml` from protected `main`. Runs for a region share a
concurrency group; other regions do not need to hand back their previews first.
Do not overwrite a preview still needed for R8. Existing successful shared-stage
runs remain readable while that origin still serves the exact candidate. The
map build resource gates and production pointer flow are unchanged.

The lead runs this from the reviewed operator checkout, **not** from the
candidate tree. Fetch the exact candidate objects first. Use a region you own,
without an active FIX builder, and only while Central serves its pinned preview.

```sh
python scripts/relief/release_region.py --region ID --pr NUMBER --head SHA \
    --preview-run RUN_ID --out OUT
```

This read-only check compares the served candidate and the exact draft asset
inventory with the rehashed local package. It does not authenticate R8 or code
approval. To write, add `--apply`; the entry point must acquire
the one-writer claim itself and refuses if it is busy, including when a parent
already holds it. Inherited Hermes database or root overrides must resolve to
the shared SkipperCast board, or the operator refuses before any R8 or release
action. The operator does not clear a worker's database pin.
The pointer PR needs the exact technical label
`hold: relief transport pending` before it goes ready, so the merge driver
cannot merge it before the transport exists. Never reuse or remove an owner
hold for this. A held PR does not get an automatic code review from the merge
driver: the lead requests the normal independent exact-head code review
separately through Paperclip. The operator itself removes the technical label
under its writer claim, only after the final tag and PR receipt read back; a
later run finds the published tag and receipt, writes nothing and prints the
tag URL. Without them, a missing label still refuses.

For a replacement that retains the prior chart, the **attended operator**
runs the collection command printed by the read-only check, from an installed
main checkout with frozen dependencies. It checks mapgate itself. If the
gate returns `WAIT`, retry later. Retain the private directory it prints
and add `--chart-views /tmp/review-chart-XXXXXX` with that actual directory,
plus `--checkout PATH`, the absolute path of a ready checkout whose
`scripts/relief/review-chart.mjs` is hosted main's and whose frozen
`node_modules` are installed. `--verify` runs from that checkout, and the R8
card names it so that the reviewer can use it read-only. A checkout that is
not ready refuses with `SETUP (not a finding)`,
to the read-only check and each `--apply` for this candidate. The standard
camera is required. Additional camera comparisons can supplement it.

Before filing or reusing R8 and again before publication, the operator
checks the manifest and all 26 PNGs against the candidate, the current
preview and live chart bytes, and both reader hashes. Keep the same
directory intact while the review is open. If inputs change, stop and
reconcile the evidence with the review owner. A replaced capture needs
independent review again. The reviewer verifies the hashes, opens the
images read-only and compares the actual chart on First and Boat offline,
including raised Layers and return, and on desktop. The collector also
writes one line-to-geometry sheet (`*-geo.png`, hashed in `views.json`
`sheets`) for each image with a visible chart opening. A sheet shows the
opening as captured, contrast-stretched, and stretched with the shipped
lines the reader keeps at that zoom projected on top, so that faint,
unlabelled metre lines can be checked against their geometry. Views
collected before the sheets existed still verify. Inaccessible images,
unexplained changes and new blanks are findings. The capture never grants
approval or substitutes for reviewing the package and the preview.

Before filing R8, `--apply` verifies the local envelope, QA and layer bytes
against the candidate's pins and requires the matching hosted draft inventory.
The same command files or finds the independent R8 card, returns while it is
pending, and on a later run reads the `codex-reviewer` completion directly
from the board. A PR comment or a local approval file is not an input. With
exact-head code approval, required CI, the current preview and scope exactly
`ALL`, it writes a temporary approval, stages the verified public inventory,
compares it with the preview draft, and creates and verifies a non-latest final
release. The PR comment records the full head, R8 run, preview run and verified
transport. If a write returns an uncertain result, re-read the exact tag and PR
before retrying; never clobber a mismatched or partial draft. Use the existing
attended R8 path where this operator path has not passed its live pilot.

**Region WORK done-check:** Record the authenticated R8 run and verified final
tag for the exact candidate, or explicitly record reuse of an unchanged prior
reviewed transport. A successful preview or a GitHub release alone is not
done. After the merge driver merges, compare the ordinary production pointer,
archive, digest root and applicable contours against the reviewed assets, and
link that readback on the region WORK issue.
