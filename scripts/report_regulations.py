"""Report every discovered region's regulatory checks in the scheduled job."""
import argparse
import json
import os
from pathlib import Path
import re

REGION_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]{0,63}')


def _status_line(ident, watch):
    """The region's one status line, from the clocks the daily run carries (pipeline/rules_watch.py)."""
    state = watch['state']
    if state not in ('unchanged', 'changed-needs-review', 'unreachable', 'stale'):
        raise ValueError('unknown rules_watch state')
    detail = [f"{s['id']} {s['problem']} {s['hours']} h" for s in watch['sources']]
    if watch['expired']:
        detail.insert(0, 'reviewed period ended')
    return f"- {ident}: {state}" + (f" ({'; '.join(detail)})" if detail else '')


def _region_lines(ident, data):
    if not isinstance(data['valid_for_current_date'], bool):
        raise ValueError('valid_for_current_date must be a boolean')
    legal_review = data['rules_review_status'] == 'reviewed' and data['valid_for_current_date']
    affected = [p['name'] for p in data['species'].values() if p['issues'] or not legal_review]
    areas = [p['name'] for p in data['areas'].values() if p['issues'] or not legal_review]
    lines = [f"### {ident}", f"Jurisdiction: {data['jurisdiction_id']} · reviewed {data['reviewed_at']} · valid through {data['valid_through']}",
             f"Required sources: {len(data['checks']) - len(data['review_required'])}/{len(data['checks'])} match; legal content: {data['rules_review_status']}; review valid for today: {data['valid_for_current_date']}.",
             'Species requiring review or a fresh check: ' + (', '.join(affected) or 'none'),
             'Area notices requiring a fresh rule check: ' + (', '.join(areas) or 'none'),
             'Source review is not live military, harbor or entrance clearance.', '']
    tables = data.get('groundfish_tables')
    if tables:
        lines.insert(-1, {'matches': 'CDFW groundfish tables: lingcod and rockfish season dates, bag totals and lingcod '
                                     'size match (sub-limits and other rules not compared).',
                          'differs': 'CDFW groundfish tables DIFFER from the reviewed rules: ' + '; '.join(
                              f"{d['species']} {d['field']}" for d in tables.get('differences', [])),
                          'not-mapped': f"CDFW groundfish tables: not compared ({tables.get('reason')})."}[tables['state']])
    for source_id in data['review_required']:
        s = data['checks'][source_id]
        lines.append(f"- {source_id}: {s['status']} · {s['source_status']} · checked {s.get('checked_at')}")
    return lines, bool(affected or areas or data['review_required'] or (tables and tables['state'] != 'matches'))


def report(root):
    try:
        regions = json.loads((root / 'regions/index.json').read_text())['regions']
        if not isinstance(regions, list):
            raise TypeError('regions is not a list')
    except (OSError, UnicodeDecodeError, ValueError, RecursionError, KeyError, TypeError) as exc:
        raise SystemExit(f'regions/index.json unreadable: {type(exc).__name__}') from None
    lines = ['## Regulation coverage', '']
    needs_attention = False
    unreadable = []
    seen = set()
    statuses = []
    for position, region in enumerate(regions):
        ident = region.get('region_id') if isinstance(region, dict) else None
        if not isinstance(ident, str) or not REGION_ID.fullmatch(ident):
            unreadable.append(str(position))
            continue
        if ident in seen:
            lines.extend([f'### {ident}', f'regions/index.json lists {ident} more than once; reported once.', ''])
            unreadable.append(f'{ident} (listed twice)')
            continue
        seen.add(ident)
        if region.get('status') == 'failed':
            lines.extend([f'### {ident}', 'Regional refresh failed. Any retained receipt was not checked.', ''])
            needs_attention = True
            continue
        try:
            data = json.loads((root / 'regions' / ident / 'regulations-health.json').read_text())
            if not isinstance(data, dict) or data.get('region_id') != ident:
                raise ValueError('receipt region_id does not match the index')
            section, attention = _region_lines(ident, data)
            status = _status_line(ident, data['rules_watch']) if 'rules_watch' in data else None
        except FileNotFoundError:
            problem = 'missing'
        except (OSError, UnicodeDecodeError, ValueError, RecursionError, KeyError, TypeError, AttributeError) as exc:
            problem = f'unreadable ({type(exc).__name__}: {str(exc)[:120]})'
        else:
            lines.extend(section)
            needs_attention |= attention
            if status:
                statuses.append(status)
            continue
        lines.extend([f'### {ident}', f"regulations-health.json {problem}; this region's rules were not checked.", ''])
        unreadable.append(ident)
    if statuses:
        lines[2:2] = [*statuses, '']
    return '\n'.join(lines) + '\n', needs_attention or bool(unreadable), unreadable


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--root', type=Path, required=True)
    args = p.parse_args()
    markdown, attention, unreadable = report(args.root)
    print(markdown)
    if os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a') as stream:
            stream.write(markdown)
    stale = re.findall(r'^- ([A-Za-z0-9_-]+): stale', markdown, re.M)
    if stale:
        print(f"::warning title=Fishing rules stale::{', '.join(stale)}")
    if attention:
        print('::warning::Regulatory sources or content need review. Affected species withhold season-open status; consult the regional report.')
    if unreadable:
        print(f"::error::Regulation health unreadable for: {', '.join(unreadable)}")
        raise SystemExit(1)
