#!/usr/bin/env python3
"""Summarize one live-conditions cycle.

Publication failures and missing products fail the cycle. Degraded or missing
individual sources (a buoy spectrum, one satellite analysis) are expected on
most runs; they are reported as warnings so a red run always means the public
feed did not update.
"""
import argparse
import json
import os
from pathlib import Path

PRODUCTS = ('latest.json', 'regions/index.json', 'intelligence-health.json', 'habitat-health.json')


def _bad_key(name, data):
    """Return the first missing or wrongly typed key path of one product, or None."""
    data, latest = (data if isinstance(data, dict) else {}), name == 'latest.json'
    for key, kind in (('completed_at', str), ('sources', dict), ('health', dict)) if latest else (('regions', list),):
        if not isinstance(data.get(key), kind):
            return key
    # Rows are named by position, never by the file's own key text.
    rows = list(data['sources'].values()) if latest else data['regions']
    fields = (('name', str), ('status', str)) if latest else (('region_id', str), ('status', str), ('issues', list))
    for i, row in enumerate(rows):
        for key, kind in fields:
            if not isinstance(row, dict) or not isinstance(row.get(key), kind):
                return f"{'sources' if latest else 'regions'}[{i}].{key}"
    if latest and not isinstance(data['health'].get('issues'), list):
        return 'health.issues'
    return None


def annotation(text):
    """Return issue text as a safe workflow-command message: cut to 300 chars, then %, CR and LF encoded."""
    text = str(text)
    text = text[:300] + '…' if len(text) > 300 else text
    return text.replace('%', '%25').replace('\r', '%0D').replace('\n', '%0A')


def summarize(output, outcome):
    """Return (markdown lines, failures, warnings) for one cycle."""
    lines, failures, warnings = ['## Regional evidence publication', 'Publication: ' + outcome], [], []
    if outcome != 'success':
        lines.append('This cycle did not confirm a new publication. The public feed remains the last confirmed generation.')
        failures.append('Publication was not confirmed')
    for name in PRODUCTS:
        path = Path(output) / name
        if not path.is_file():
            # The intelligence layers follow the readings: before a job's first good run the last published ones stay.
            (warnings if name == 'intelligence-health.json' else failures).append(name + ' was not produced')
            continue
        try:
            data = json.loads(path.read_text(encoding='utf-8'))
        except (OSError, UnicodeDecodeError, ValueError, RecursionError):
            failures.append(name + ' is unreadable')
            continue
        if bad := _bad_key(name, data):
            failures.append(f'{name}: {bad} missing or wrong type')
            continue
        if name == 'latest.json':
            lines.append('Buoy feed collected ' + data['completed_at'])
            for source in data['sources'].values():
                sample = (source['data'] if isinstance(source.get('data'), dict) else {}).get('sample_at', 'unavailable')
                lines.append(f"- {source['name']}: {source['status']}; observed {sample}")
            warnings.extend(data['health']['issues'])
        else:
            lines.append('\n### ' + name)
            for region in data['regions']:
                lines.append('- ' + region['region_id'] + ': ' + region['status'])
                if isinstance(region.get('error_class'), str) and region['error_class']:
                    lines.append(f"  - Refresh failed ({region['error_class']}): {region['error'] if isinstance(region.get('error'), str) else ''}; "
                                 'its last publication stays in place')
                coverage = region.get('forecast_coverage')
                if isinstance(coverage, dict) and all(key in coverage for key in ('rated_point_days', 'point_days', 'two_model_point_days')):
                    lines.append(f"  - Seven-day wind + seas: {coverage['rated_point_days']}/{coverage['point_days']} point-days; "
                                 f"two-model comparison: {coverage['two_model_point_days']}/{coverage['point_days']}")
                # Line breaks inside one issue or gap become spaces so it stays one Markdown list line.
                lines.extend('  - Source issue: ' + ' '.join(str(issue).split()) for issue in region['issues'])
                lines.extend('  - Coverage gap: ' + ' '.join(str(gap).split()) for gap in (region['coverage_gaps'] if isinstance(region.get('coverage_gaps'), list) else []))
                warnings.extend(region['issues'])
    if warnings:
        lines.append(f'\n{len(warnings)} source(s) degraded this cycle; the feed was still published with their last good values or gaps.')
    return lines, failures, sorted(set(map(str, warnings)))


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--output', default='var/live')
    parser.add_argument('--outcome', default=os.environ.get('PUBLICATION_OUTCOME', 'unknown'))
    args = parser.parse_args()
    lines, failures, warnings = summarize(args.output, args.outcome)
    summary = os.environ.get('GITHUB_STEP_SUMMARY')
    if summary:
        with open(summary, 'a') as handle:
            handle.write('\n'.join(lines) + '\n')
    for warning in warnings:
        print('::warning title=Degraded source::' + annotation(warning))
    if failures:
        raise SystemExit('Publication failed or products missing: ' + '; '.join(failures))
    print(f'Published; {len(warnings)} degraded source(s).')


if __name__ == '__main__':
    main()
