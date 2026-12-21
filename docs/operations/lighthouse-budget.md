# Lighthouse size budget (phone, 390 px)

`e2e/lighthouse.spec.ts` runs Lighthouse on three pages at 390 x 844 in the browser tier of Offline checks (one e2e
shard, on every pull request that touches the web and on main). It complements the [size budget](perf-budget.md), which
adds up built files: this check opens each page and counts what the browser really loads, warm-ups included.

| Page | Opens | Script bytes (main 9c0f032) | Style bytes | Requests |
| --- | --- | --- | --- | --- |
| `guest` | the trip page a visitor gets at `/`, on Morro Bay | 159,804 | 59,740 | 25 |
| `landing` | the original homepage | 1,844,616 | 76,243 | 147 |
| `map` | `/map?region=morro-bay` | 2,919,982 | 127,980 | 117 |

**What fails.** Script bytes, style bytes or requests above `max` in `scripts/lighthouse-budget.json` (main plus 5%).
Bytes are uncompressed, and only files this repository serves count. Live feeds and other sites are blocked, so the
numbers do not move from run to run.

**What is only reported.** Score, largest paint (LCP), blocking time (TBT) and layout shift (CLS). A shared runner
changes them, so they never fail a pull request. The numbers are for comparing runs, not for describing a real phone.

If Lighthouse measures nothing (a trace error on a busy runner) the page is opened again, three times at most. A page
that was measured is never measured again.

## Read the result and the trend

- The run's summary page in GitHub Actions shows the table, with each page's change from main when the budget was set.
- Every run prints one `[lighthouse] {...}` line. CI keeps it for 15 days in one of the `e2e-json-*` artifacts:

  ```bash
  gh run download <run id> --pattern 'e2e-json-*' --dir var/lh
  jq -r '.. | objects | .stdout[]?.text? // empty' var/lh/*/e2e-run.json | grep '^\[lighthouse\] {'
  ```

## Change a budget

1. Try to shrink the page first: load the new code on first use.
2. Run `pnpm build && pnpm e2e e2e/lighthouse.spec.ts --project=phone`.
3. In `scripts/lighthouse-budget.json`, set the page's `main` to the numbers printed and its `max` to those plus 5%
   (bytes rounded up to 1,000). Add the new `max` to the end of `history` with a `reason` saying what grew and why.
   `tests/test_lighthouse_budget.mjs` fails if `max` and the last entry differ. Lower a budget the same way after a saving.

The budget-drift bot does not raise these numbers.
