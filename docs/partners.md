# Partner fishing reports

A tackle shop or landing that has given permission can have a short excerpt of its own fishing report on the matching port page, with its date and a prominent link to its site. The list is `catalog/partners.json`. It is empty: **no partner is added until the owner approves the outreach and the partner says yes.**

## What shows

"Report from <Partner>" shows the newest report's date, an excerpt within the agreed length and a normal followed link to the partner's site. It says the words are the partner's, not a SkipperCast forecast.

Nothing shows when:

- the permission is missing, incomplete, dated in the future or past its `ends_on`;
- the newest report is more than 14 days old, or has a future date;
- the place is not in the partner's `places`.

`server/partner-reports.ts` applies these rules each time a page is rendered, so an old report goes away by itself.

## Add a partner

1. Get a written yes that covers showing an excerpt, its length and the places. Keep that message in private records. This repository is public.
2. Add the record in a reviewed pull request, and change the empty-list check in `tests/test_partner_reports.mjs`:

```json
{
  "id": "example-tackle",
  "name": "Example Tackle",
  "site": "https://www.tackle.example/",
  "places": ["morro-bay"],
  "permission": {"granted_on": "2026-09-01", "by": "owner", "max_characters": 280},
  "receive": {"method": "rss", "url": "https://www.tackle.example/reports.xml"},
  "reports": [{"date": "2026-09-26", "text": "Their words.", "url": "https://www.tackle.example/reports/26"}]
}
```

| Field | Rule |
| --- | --- |
| `places` | Port ids from `catalog/home-ports.json` |
| `permission.by` | The person's role ("owner", "manager"). Never a name, email address or phone number |
| `permission.max_characters` | The agreed excerpt length, 600 at most. Longer text is cut at a word |
| `permission.ends_on` | Optional last day |
| `receive.method` | `rss` or `page` (their public feed or page, with `url`), or `sent` (text they send us) |
| `reports[].date` | The date on their report, not the day we received it |
| `reports[].url` | Optional page for that report. A link to another site is ignored and the partner's `site` is used |

## Update or remove

Reports are added by hand: put the partner's own words in `reports`, unedited, and merge. Nothing fetches a feed automatically; `receive` records what we may read. To withdraw a partner, delete the record. The report leaves the page once that change is deployed and the page cache (five minutes) expires.

If a partner ever pays or gives something in return, the link must become `rel="sponsored"` and the page must say so. This version does not support that.
