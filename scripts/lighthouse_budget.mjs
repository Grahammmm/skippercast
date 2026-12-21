// AGE-6673: the arithmetic behind e2e/lighthouse.spec.ts. Pure functions, no browser and no network:
// Lighthouse's report in, one row per page out, compared with scripts/lighthouse-budget.json.
// How to read and raise a budget: docs/operations/lighthouse-budget.md.

/** What can fail the check. Uncompressed bytes and counts only: they do not move with the runner's speed. */
export const GATED = ['script_bytes', 'style_bytes', 'requests'];
const TYPES = {Script: 'script_bytes', Stylesheet: 'style_bytes'};

/** One page's numbers from a Lighthouse result (`lhr`). Throws where Lighthouse did not measure the page. */
export function summarize(lhr) {
  if (lhr.runtimeError) throw new Error(`Lighthouse could not measure ${lhr.requestedUrl}: ${lhr.runtimeError.code}`);
  const row = {script_bytes: 0, style_bytes: 0, requests: 0};
  const origin = new URL(lhr.finalDisplayedUrl).origin;
  for (const item of lhr.audits['network-requests'].details.items) {
    // Only files this repository serves. Blocked live feeds and other origins never count.
    if (!item.url.startsWith(origin + '/') || !(item.statusCode >= 200 && item.statusCode < 300)) continue;
    row.requests += 1;
    if (TYPES[item.resourceType]) row[TYPES[item.resourceType]] += item.resourceSize;
  }
  if (!row.script_bytes || !row.style_bytes) throw new Error(`No scripts or no styles were loaded by ${lhr.requestedUrl}`);
  const value = id => lhr.audits[id].numericValue;
  return {...row, score: Math.round(lhr.categories.performance.score * 100), lcp_ms: Math.round(value('largest-contentful-paint')),
    tbt_ms: Math.round(value('total-blocking-time')), cls: +value('cumulative-layout-shift').toFixed(3)};
}

/** The budgets this row is over, as sentences. A missing or malformed budget is an error, never a pass. */
export function overBudget(page, row, budget) {
  return GATED.flatMap(key => {
    const max = budget?.max?.[key];
    if (!Number.isInteger(max) || max <= 0) throw new Error(`scripts/lighthouse-budget.json has no usable ${page}.max.${key}`);
    return row[key] > max ? [`${page}: ${key} is ${row[key]}, budget ${max}`] : [];
  });
}

/** Markdown for the job summary: size against budget and against main when the budget was set, then the advisory timings. */
export function table(rows, budgets) {
  const n = v => v.toLocaleString('en-US');
  const cell = (row, budget, key) => {
    const change = row[key] - budget.main[key];
    return `${n(row[key])} of ${n(budget.max[key])} (${change > 0 ? '+' : ''}${n(change)})`;
  };
  return ['| Page | Script bytes | Style bytes | Requests | Score* | LCP* | TBT* | CLS* |', '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...Object.entries(rows).map(([page, row]) => `| ${page} | ${GATED.map(key => cell(row, budgets[page], key)).join(' | ')} | ${row.score} | ${n(row.lcp_ms)} ms | ${n(row.tbt_ms)} ms | ${row.cls} |`),
    '', 'In brackets: change from main when the budget was set. *Reported only: timings move with the runner and never fail the check.'].join('\n');
}
