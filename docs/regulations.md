# Regional regulations

The compact Rules card follows the selected forecast date and time, or a date chosen in the card. It shows season status, daily and possession limits, size, method, sublimits and direct official links. Lingcod and rockfish share a selector but retain separate legal limits. An opening with a start time is never treated as an all-day opening.

Each region binds one jurisdiction in `jurisdictions/<id>.json`. Morro Bay–Avila and Cambria–San Simeon share California Central; Southern California uses its own management area and species records. The September 22, 2026 review covers the remainder of 2026. The registries end on March 31, 2027 even where a described season extends past it. Future openers requiring review remain unconfirmed.

Season, gear and local access are separate. The Southern card includes Channel Islands park rules, Anacapa and San Miguel special closures, Catalina exceptions, military island access and mainland naval restrictions. Official legal text is checked; live Navy clearance is not. The map conservatively excludes mapped MPAs and groundfish exclusion areas. It does not dynamically apply every date-dependent RCA boundary or operational closure. Habitat outlines are not clearance to fish there. Consult the exact official boundaries before choosing a position.

A season window may include a source-linked `geography` latitude band when an official opening covers only part of a regional package. The rules engine checks the selected point or every vertex of a selected outline; it withholds an open badge when no position is chosen or an outline crosses the line. The geographic source must be one of that species' watched dependencies. This supplements, and never replaces, the exact MPA and other exclusion screens.

## One process for every coast

```mermaid
flowchart LR
    R[Region: species and jurisdiction] --> J[Jurisdiction: authorities and exact sources]
    J --> C[Bounded HTML, PDF and eCFR collectors]
    C --> P[Raw review packet and receipts]
    P --> D[Read source; record approve or hold decision]
    D --> B[Reviewed rules and source fingerprints]
    B --> V[Compile: geography, species and identity checks]
    C --> M[Daily comparison against reviewed fingerprints]
    M --> H[Per-region species and area health]
    H --> U[Rules card: current, changed or unavailable]
    V --> U
```

The existing `Daily fishing evidence` workflow discovers every non-draft region at 04:17 America/Los_Angeles. A source request records its URL, final URL, retrieval time, HTTP result and raw hash. The shared normalizers use visible text **and linked document URLs** for HTML, bytes for PDF, and exact section text for the supported eCFR API. The API's title current-through date is recorded separately from retrieval time and section amendment history. Compression is bounded; eCFR calls are paced and share metadata within a run.

On macOS, Python can fail to validate some California agency certificate chains even when the system trust store succeeds. Until September 29 the daily collector retried exact reviewed watch URLs on `wildlife.ca.gov`, `nrm.dfg.ca.gov` and `fgc.ca.gov` through system curl; a September 24 Bodega draft rehearsal recovered the general rules, state PDF and Commission source checks that way. That fallback is gone: all collectors use `skippercast.http.Session`, which verifies against the operating-system trust store when the `tls` extra (`truststore`) is installed, so run local macOS collections with `pip install -e ".[tls]"`. Without it a certificate failure leaves the source failed or retained, never unverified; certificate checking is never disabled. CDFW's former `/Crab` watch permanently redirected to its canonical crab page; all five jurisdictions now watch the exact destination. New hash-bound decisions record that the Northern, Mendocino and San Francisco source fingerprints were unchanged. Central and Southern pages were compared against their archived approved source bytes: the only normalized difference in their changed pages was the site navigation label “News Room” becoming “Newsroom”; rule text and linked resources were unchanged. All five applied reviews returned no source requiring review. This source review does not supply live legal access or finish any draft region. NOAA CoastWatch SST, chlorophyll and radar-current requests still failed from that Mac with a network-route error; their missing values stay missing.

A fresh download must match its exact reviewed URL, normalizer and fingerprint. Changed, missing, failed, retained, future-dated or over-36-hour-old checks withhold season-open status for dependent species. The approved rule-content hash also covers seasons, limits, methods, dependencies, authority hosts and area notices: editing those requires another review. A successful request never approves a legal change. Pending proposals are monitored but do not become effective rules without their effective-date evidence.

**Which pages block which species (California Central, policy-A, G 2026-11-12).** A watched page either blocks or is an "also check" link. In `jurisdictions/california-central.json`, `required_source_ids` (in-season notices and the regulations booklet) block every species; `species_required_source_ids` makes the health-advisory page block Dungeness crab only; `also_check_source_ids` (Commission proposals and the health page) are links a species lists under `also_check_source_ids` and never blocks. An edit to a link page still shows in the daily check and in `review_required`, but removes no species' season status. `validate_bindings` refuses a registry that drifts from this. The other jurisdictions keep their current policy until their next review.

The data branch publishes `regions/<id>/latest.json` and `regions/<id>/regulations-health.json`, plus source-health reports and history. The legacy root feed is only an alias for Morro Bay. All regions appear in the Actions summary, including affected species and area notices. The app checks the regional feed hourly and retains a dated bundled fallback. Schedule delays remain visible. No per-region cron, app fork, or personal notification route is added.

## Review or add a jurisdiction

1. Define jurisdiction identity, approved authority hosts, exact source URLs, adapter format and shared dependencies. Add every active regional species, its gear, effective dates and source dependencies. Bind local MPA, health, in-season and access notices. A nearby region's rules are not a default for a new coast.
2. Collect a new immutable local evidence directory. Read the official text and linked current documents, resolve differences by jurisdiction and effective date, and edit the registry. Raw files stay under ignored `var/`; public decision records contain conclusions and fingerprints.

   ```bash
   PYTHONPATH=src python -m skippercast.pipeline.regulation_review collect \
     --jurisdiction california-southern --output var/rules/new-review
   PYTHONPATH=src python -m skippercast.pipeline.regulation_review fingerprint \
     --jurisdiction california-southern
   ```

   If the local Mac cannot reach the official hosts, the existing `Regional legal review packets` Actions workflow retains a ZIP per Northern, Mendocino, San Francisco and Southern California jurisdiction. Central California is collected locally: its Vandenberg maritime page refuses the download, and the verifier requires every source. Download that run's ZIP into ignored `var/rules/` and verify it before inspecting or extracting source documents:

   ```bash
   PYTHONPATH=src python scripts/verify_legal_review_artifact.py \
     var/rules/san-francisco-cloud-review.zip \
     --jurisdiction california-san-francisco \
     --output var/rules/san-francisco-verification.json
   ```

   The verifier requires every source to have succeeded, compares exact URLs and normalizers with the current jurisdiction, checks the legal-content fingerprint, and recomputes every HTML/PDF/eCFR source hash from the archived bytes. It rejects unsafe ZIP members. A verification receipt proves source identity and integrity only; the reviewer must still read the documents, resolve spatial and method rules, and write the explicit decision. Archives and receipts under `var/` are not published to the website.

   Before re-signing, compare the saved packets offline with `python -m skippercast.pipeline.regulation_review diff --old var/rules/previous-review --new var/rules/new-review` (optionally `--source ID`). This does not approve changes.

3. Write a decision JSON using `jurisdictions/reviews/` as examples. It records the actual review time, revision, jurisdiction, exact legal-content hash, explicitly reviewed species, and each inspected source hash with an `approve` or `hold` conclusion. Failed sources can be held; they cannot be approved. Holds stay visible and affect their own dependencies. Do not copy all new hashes into an approval automatically.

   A source whose text changed since the last approval also needs four things in its entry. One that did not change needs them only when it answers for a difference in the rules (below):

   ```json
   "read_by": "who read the page", "checked_by": "somebody else who checked that reading",
   "page_date": "2027-03-18", "meaning": "same meaning"
   ```

   `page_date` is the page's own date, or the words `the page gives no date`. `meaning` is `same meaning` or `meaning changed`. The second waits for Graham: add `"graham_yes": {"card": "the card's number", "date": "2027-03-19"}`. Decisions made before this rule stay as they are, as records.

   The gate compares everything that the content fingerprint covers with the last approved registry: each species and area notice with all its fields and the pages it cites, the notes for every fish, the regions, and the name and address of each page. Only the approved period (`valid_from`, `valid_through`) is left out.

   - A page that the rule cites, now or before, changed: any difference in the rule needs `meaning changed` with Graham's yes on one of those changed pages. Another page of the same rule cannot answer for it, and a changed page on hold answers nothing.
   - None of them changed: somebody still has to answer for any difference, one of wording too. Either `same meaning` with two different names and the page's date, or `meaning changed` with Graham's yes, on a page that the rule cites now.
   - `same meaning` is refused when a number, month or date in a text differs, anything in `windows`, a line that comes or goes, or a page that moves to or from the rule. This only guards the readers' answer. It knows digits, month names and the common number words, not every way to write a number, and it does not see sense: that "allowed" became "prohibited" is for the two readers to catch.
   - A page that was taken out cannot be in the decision. Graham's yes on any page answers for its record, best on one that its rules cite now. A new page, also one that replaces another, needs his yes on itself.
   - The notes for every fish and the regions rest on all pages.
4. Apply the decision and compile. The gate rejects wrong jurisdictions, changed legal content, incomplete decisions, missing or stale evidence, wrong URLs, wrong normalizers, and reviews predating source retrieval. It reads the last approved registry from `origin/main` itself and stops when it cannot, so fetch first. No file can take its place.

   ```bash
   git fetch origin main
   PYTHONPATH=src python -m skippercast.pipeline.regulation_review apply \
     --jurisdiction california-southern --packet var/rules/new-review/packet.json \
     --decision jurisdictions/reviews/REVIEW.json
   PYTHONPATH=src python -m skippercast.platform.build
   python -m pytest tests -k test_pipeline
   node --test tests/test_regulations.mjs tests/test_southern_species.mjs
   ```

   The daily triage (`scripts/rules_triage.py`) keeps one card for each changed page in its archive, `cards/<page>/card.json` and `card.html`: each approved version and the new text side by side, and what it touches. `card.html` has the whole texts folded below; `card.json` holds 4,000 characters and says in its last line when it was cut. The newest reading counts, by its moment; when it found the approved text and another region still has a changed one, the card names that region and the time. A card goes when every region that uses the page has a receipt from the last 24 hours that says it read the page and it is the approved one. Which regions use a page comes from today's registry and region files, not from the receipt. When no region uses it any more, the first line of the card says so, the report names it once (`unused_cards`; again if a run stopped before it was out), and the card goes after 30 days. Nothing sends the cards yet.

5. Publish through the existing code and data workflows; verify the first regional receipt. Inspect `regulations-health.json` and `python scripts/report_regulations.py --root var/daily`. A website release bundles the reviewed snapshot; daily source checks continue independently. Changes awaiting interpretation require another evidence review, not a baseline reset.

Whole-document changes can cause conservative false alarms. The selected monitored links do not exhaust every legal authority or last-minute notice. Live entrance clearance, operational military restrictions, toxin advisories and exact position still require a trip-time check.
