"""How long has each cited rules source been changed or unreachable? No model and no network.

Each daily run carries two clocks per source forward from the previous published receipt. A
region is ``stale`` once a source that a species or area notice depends on has been unreachable
for more than 72 hours, or changed and unreviewed for more than 48 hours, or its reviewed period
has ended. The app already withholds "open" for such a source at once; these clocks say which
ones now need somebody to act.
"""
from datetime import datetime, timedelta, timezone

UNREACHABLE_LIMIT = timedelta(hours=72)
CHANGED_LIMIT = timedelta(hours=48)


def _since(value, now):
    """The carried start time, or ``now`` when there is none that can be trusted."""
    try:
        started = datetime.fromisoformat(value.replace('Z', '+00:00'))
    except (AttributeError, ValueError):
        return now
    return started if started.tzinfo and started <= now else now


def _stamp(value):
    return value.astimezone(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')


def carry(health, previous, now):
    """Add the clocks to ``health['checks']`` and the verdict to ``health['rules_watch']``.

    ``previous`` is the last published receipt of the same region, or None. A failed read does not
    reset the change clock: only a matching read clears it.
    """
    old = previous.get('checks') if isinstance(previous, dict) else None
    old = old if isinstance(old, dict) else {}
    groups = {kind: health.get(kind, {}).values() for kind in ('species', 'areas')}
    needed = {source for rows in groups.values() for row in rows for source in row['required_sources']}
    problems = []
    for ident, check in health.get('checks', {}).items():
        if check['status'] in ('unchanged', 'out-of-scope'):
            continue
        before = old.get(ident)
        before = before if isinstance(before, dict) else {}
        unreachable = check['status'] == 'unavailable'
        if unreachable:
            started = _since(before.get('unreachable_since'), now)
            check['unreachable_since'] = _stamp(started)
            if before.get('changed_since'):
                check['changed_since'] = before['changed_since']
        else:
            started = _since(before.get('changed_since'), now)
            check['changed_since'] = _stamp(started)
        if ident not in needed:
            continue
        late = now - started > (UNREACHABLE_LIMIT if unreachable else CHANGED_LIMIT)
        # A change seen before the source went dark is still waiting for its review.
        if unreachable and check.get('changed_since'):
            late = late or now - _since(check['changed_since'], now) > CHANGED_LIMIT
        problems.append({'id': ident, 'problem': 'unreachable' if unreachable else 'changed',
                         'hours': int((now - started).total_seconds() // 3600), 'stale': late})
    late = {p['id'] for p in problems if p['stale']}
    expired = not health.get('valid_for_current_date')
    if expired or late:
        state = 'stale'
    elif any(p['problem'] == 'changed' for p in problems) or health.get('rules_review_status') != 'reviewed':
        state = 'changed-needs-review'
    elif problems:
        state = 'unreachable'
    else:
        state = 'unchanged'
    health['rules_watch'] = {
        'state': state, 'expired': expired, 'sources': problems,
        **{kind: sorted(row['name'] for row in rows if expired or late & set(row['required_sources']))
           for kind, rows in groups.items()},
    }
    return health
