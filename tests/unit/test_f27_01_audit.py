"""Offline CLI receipt verification; no survey data or provider calls."""
import json
import sys

import pytest

from research.scripts import audit_csumb_source_policy as policy


@pytest.mark.parametrize('same_path', [True, False], ids=['same-path', 'distinct-path'])
@pytest.mark.parametrize('changed', [True, False], ids=['changed', 'matching'])
def test_reviewed_receipt_before_output(same_path, changed, tmp_path, monkeypatch):
    # Writing first hides a mismatch for the same path and clobbers distinct output.
    report = {'checked_at': 'fresh', 'website_redistribution_cleared': False}
    monkeypatch.setattr(policy, 'fetch', lambda _: b'synthetic')
    monkeypatch.setattr(policy, 'audit', lambda *_: report)
    baseline = tmp_path / 'reviewed.json'
    output = baseline if same_path else tmp_path / 'new.json'
    prior = {**report, 'checked_at': 'reviewed'}
    if changed:
        prior['website_redistribution_cleared'] = True
    reviewed_bytes = (json.dumps(prior) + '\n').encode()
    baseline.write_bytes(reviewed_bytes)
    output_bytes = reviewed_bytes if same_path else b'{"previous": true}\n'
    if not same_path:
        output.write_bytes(output_bytes)
    monkeypatch.setattr(sys, 'argv', ['source-policy', '--verify', str(baseline), '--output', str(output)])

    if changed:
        with pytest.raises(ValueError, match='Official CSUMB source-policy pages changed'):
            policy.main()
        assert output.read_bytes() == output_bytes
        assert baseline.read_bytes() == reviewed_bytes
    else:
        # An open reader still sees the old bytes after an atomic replacement.
        with output.open('rb') as reader:
            policy.main()
            assert reader.read() == output_bytes
        actual = json.loads(output.read_bytes())
        assert actual.pop('checked_at') != 'reviewed'
        assert actual == {'website_redistribution_cleared': False}
        if not same_path:
            assert baseline.read_bytes() == reviewed_bytes
