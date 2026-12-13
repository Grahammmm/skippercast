"""The first-preview command must not leave a candidate beside stale contours."""
import json
import subprocess
from types import SimpleNamespace

import pytest

from scripts.relief import prepare_first_central_preview as producer
from tests._support import ROOT
from tests.unit.test_central_region_packet_compare import GEN, stage, write


def make_packet(tmp_path, monkeypatch, empty=None):
    root = tmp_path / 'build' / 'crescent-city'
    style = {'contours': {'mode': 'fixture'}}
    provenance = {'region_id': root.name, 'contours': style['contours'], 'set': 'ft-v2', 'units': 'ft'}
    feature = {'type': 'Feature', 'properties': {'kind': 'contour', 'depth_ft': 60, 'minzoom': 8},
               'geometry': {'type': 'LineString', 'coordinates': [[-124.1, 41.7], [-124.2, 41.8]]}}
    detail, overview = (write(root, path, {'type': 'FeatureCollection', 'provenance': provenance,
                                         'features': [] if empty == path else [feature]})
                        for path in (producer.DETAIL, producer.OVERVIEW))
    contour = stage(root, 'contours', '1' * 64, outputs=[detail, overview])
    archive = {'path': producer.package.ARCHIVE, 'sha256': 'a' * 64, 'bytes': 12}
    release = dict.fromkeys(producer.package.METADATA) | {
        'region': root.name, 'generation': GEN, 'digest_root_sha256': 'b' * 64, 'style': style,
    }
    released = write(root, f'release/{GEN}/release.json', release)
    packed = stage(root, 'package', GEN, [contour], [released])
    qa = write(root, f'qa/{GEN}/qa.json', {'status': 'PASS'})
    qa_stage = stage(root, 'qa', '2' * 64, [packed, contour], [qa],
                     inputs=[{'role': 'contours', 'path': producer.DETAIL, 'sha256': detail['sha256']}])
    env = write(root, f'review/{GEN}/envelope.json', {'schema': 'fixture-envelope'})
    stage(root, 'envelope', '3' * 64, [packed, qa_stage], [env])
    # The envelope module owns real schema/QA/layer verification; this test exercises the extra joins.
    monkeypatch.setattr(producer.envelope, 'verify_artifacts', lambda _: SimpleNamespace(
        envelope_sha256=env['sha256'], generation=GEN, layers=[archive], release=release,
        release_sha256=released['sha256'], qa_sha256=qa['sha256']))
    monkeypatch.setattr(producer.envelope, 'survey_pointer_member', lambda _: {})
    monkeypatch.setattr(producer.package, 'validate_schema', lambda *_: None)
    return root, root / env['path'], env['sha256']


@pytest.fixture
def packet(tmp_path, monkeypatch):
    return make_packet(tmp_path, monkeypatch)


@pytest.mark.parametrize('empty', [producer.DETAIL, producer.OVERVIEW])
def test_legacy_qa_pass_cannot_admit_an_empty_pair(tmp_path, monkeypatch, empty):
    root, env, pin = make_packet(tmp_path, monkeypatch, empty=empty)
    with pytest.raises(ValueError, match=f'{empty}: no depth contours'):
        producer.verified_inputs(env, root.name, pin)


def test_matching_receipts_generate_first_pointer_and_exact_contours(packet):
    root, env, pin = packet
    pointer, pair = producer.verified_inputs(env, root.name, pin)
    assert pointer['envelope_sha256'] == pin and pointer['previous'] is None
    assert pair == tuple((root / path).read_bytes() for path in (producer.DETAIL, producer.OVERVIEW))


def _served(region, contours=None):
    style = {'baked': 'd' * 64, 'built_with': 'nearshore-v1.0.0', 'contours': contours, 'habitat': None}
    return {'region': region, 'generation': 'e' * 64, 'release_sha256': 'f' * 64, 'envelope_sha256': 'c' * 64,
            'sha256': '9' * 64, 'bytes': 7, 'status': 'reviewed', 'style': style}


def test_served_terrain_only_pointer_becomes_rollback_lineage(packet):
    # Fort Bragg (AGE-553) is served terrain-only; its first contours replace that pointer and keep it as lineage.
    root, env, pin = packet
    served = _served(root.name)
    pointer, _ = producer.verified_inputs(env, root.name, pin, served)
    assert pointer['previous'] == {key: served[key] for key in (
        'generation', 'release_sha256', 'envelope_sha256', 'sha256', 'style')}
    assert pointer['envelope_sha256'] == pin


@pytest.mark.parametrize('served', [_served('crescent-city', contours='8' * 64), _served('other-coast')])
def test_refuses_a_served_pointer_with_contours_or_of_another_region(packet, served):
    root, env, pin = packet
    with pytest.raises(ValueError, match='not a first contour preview|another region'):
        producer.verified_inputs(env, root.name, pin, served)


def test_replace_keeps_a_served_contour_pointer_as_lineage(packet):
    # A fine rebuild of a served contour region (Shelter Cove, AGE-828) replaces pointer and contours.
    root, env, pin = packet
    served = _served(root.name, contours='8' * 64)
    pointer, _ = producer.verified_inputs(env, root.name, pin, served, replace=True)
    assert pointer['previous'] == {key: served[key] for key in (
        'generation', 'release_sha256', 'envelope_sha256', 'sha256', 'style')}


def test_paired_pointer_spends_no_startup_bytes_on_indentation(packet):
    root, env, pin = packet
    prior = _served(root.name, contours='8' * 64)
    pointer, _ = producer.verified_inputs(env, root.name, pin, prior, replace=True)
    ordinary = producer.pointer_json(pointer, retain_previous=False)
    paired = producer.pointer_json(pointer, retain_previous=True)
    assert ordinary == json.dumps(pointer, sort_keys=True, indent=2) + '\n'
    assert paired == json.dumps(pointer, sort_keys=True, separators=(',', ':')) + '\n'
    assert len(paired.encode()) < len(ordinary.encode())
    assert producer.package.decode_document(paired.encode()) == json.loads(ordinary) == pointer
    assert producer.pointer_json(dict(reversed(pointer.items())), retain_previous=True) == paired
    assert producer.pointer_json(pointer, retain_previous=False) == ordinary


@pytest.mark.parametrize('served', [None, _served('crescent-city'), _served('other-coast', contours='8' * 64)])
def test_replace_refuses_without_served_contours_of_this_region(packet, served):
    root, env, pin = packet
    with pytest.raises(ValueError, match='--replace needs a served pointer with contours|another region'):
        producer.verified_inputs(env, root.name, pin, served, replace=True)


def test_replace_refuses_a_candidate_that_drops_the_served_survey_key(packet):
    # Shelter Cove's first fine build ran without --survey: its pointer had no survey_detail while the served one had.
    root, env, pin = packet
    served = _served(root.name, contours='8' * 64) | {'survey_detail': {'wire': {}, 'decoded': {}}}
    with pytest.raises(ValueError, match='rebuild with --survey'):
        producer.verified_inputs(env, root.name, pin, served, replace=True)


def _detail_only_candidate(root, monkeypatch, tiers):
    """The candidate's verified detail (decoded form, pinned) with one feature per tier; no gap companion."""
    features = [{'type': 'Feature', 'properties': {'tier': tier, 'sources': [] if tier == 'none' else ['s']},
                 'geometry': {'type': 'Point', 'coordinates': [-124.1, 41.7]}} for tier in tiers]
    raw = (json.dumps({'type': 'FeatureCollection', 'features': features}, sort_keys=True,
                      separators=(',', ':')) + '\n').encode()
    path = root / producer.survey_delivery.DECODED_PATH
    path.parent.mkdir(parents=True)
    path.write_bytes(raw)
    pins = {'decoded': {'sha256': producer.receipts.sha256_bytes(raw), 'bytes': len(raw)}, 'wire': {}}
    monkeypatch.setattr(producer.envelope, 'survey_pointer_member', lambda _: {'survey_detail': pins})


def _served_with_gap(region):
    return _served(region, contours='8' * 64) | {'survey_detail': {'wire': {}, 'decoded': {}},
                                                 'survey_gap': {'wire': {}, 'decoded': {}}}


def test_replace_refuses_dropping_the_served_gap_while_the_detail_has_no_survey_areas(packet, monkeypatch):
    # The Chart draws the no-survey hatch with Layers closed only from the gap companion (Sol RETURN on #4281).
    root, env, pin = packet
    _detail_only_candidate(root, monkeypatch, ['high', 'none'])
    with pytest.raises(ValueError, match='still has no-survey areas'):
        producer.verified_inputs(env, root.name, pin, _served_with_gap(root.name), replace=True)


def test_replace_may_drop_the_served_gap_when_the_detail_has_no_survey_area_left(packet, monkeypatch):
    # Shelter Cove / Fort Bragg: the fine detail covers the whole region, so survey_gap ships no companion.
    root, env, pin = packet
    _detail_only_candidate(root, monkeypatch, ['high', 'low'])
    pointer, _ = producer.verified_inputs(env, root.name, pin, _served_with_gap(root.name), replace=True)
    assert 'survey_detail' in pointer and 'survey_gap' not in pointer


def test_replace_refuses_a_detail_that_differs_from_its_pins(packet, monkeypatch):
    root, env, pin = packet
    _detail_only_candidate(root, monkeypatch, ['high'])
    (root / producer.survey_delivery.DECODED_PATH).write_bytes(b'{}\n')
    with pytest.raises(ValueError, match='survey detail bytes differ'):
        producer.verified_inputs(env, root.name, pin, _served_with_gap(root.name), replace=True)


def test_replace_may_keep_the_served_contours_but_must_change_the_pointer():
    # Fort Bragg resumed with --survey after #4258 dropped its survey layers: same contours, new pointer.
    paths = {'p', 'd', 'chart', 'sources'}
    assert producer.candidate_paths_ok({'p'}, paths, 'p', replace=True)
    assert producer.candidate_paths_ok({'p', 'd', 'chart'}, paths, 'p', replace=True)
    assert not producer.candidate_paths_ok({'d'}, paths, 'p', replace=True)
    assert not producer.candidate_paths_ok({'p', 'elsewhere'}, paths, 'p', replace=True)
    assert not producer.candidate_paths_ok({'p'}, paths, 'p', replace=False)
    assert producer.candidate_paths_ok(paths, paths, 'p', replace=False)


@pytest.mark.parametrize('options,expected', [
    ([], 'Morro needs --replace --retain-previous'),
    (['--replace'], 'Morro needs --replace --retain-previous'),
    (['--retain-previous'], 'requires --replace'),
    (['--replace', '--retain-previous'], 'missing review envelope'),
])
def test_morro_must_keep_both_charts_before_checking_the_envelope(tmp_path, monkeypatch, capsys, options, expected):
    # The dedicated stage declaration is unchanged. Only a paired replacement may reach input verification.
    monkeypatch.setattr(producer, 'trusted_base', lambda *_: None)
    monkeypatch.setattr(producer, 'git', lambda tree, *args: 'entry' if args[0] == 'ls-tree' else '{"region":"morro-bay"}')
    calls = []

    def missing(review, region, pin, served, replace):
        calls.append((region, served, replace))
        raise ValueError('missing review envelope')

    monkeypatch.setattr(producer, 'verified_inputs', missing)
    review = tmp_path / 'bundle' / 'review' / 'generation' / 'envelope.json'
    review.parent.mkdir(parents=True)
    review.write_bytes(b'{}')
    out = tmp_path / 'private'
    code = producer.main(['--controller', str(ROOT), '--base', 'a' * 40, '--region', 'morro-bay',
                          '--envelope', str(review), '--envelope-sha256', 'e' * 64, '--out', str(out), *options])
    assert code == 2 and expected in capsys.readouterr().err
    assert calls == ([('morro-bay', {'region': 'morro-bay'}, True)] if len(options) == 2 else [])
    assert not out.exists()


@pytest.mark.parametrize('region,group', [('morro-bay', 'central'), ('crescent-city', 'morro')])
def test_paired_replacement_never_crosses_stage_groups(tmp_path, monkeypatch, region, group):
    monkeypatch.setattr(producer, 'trusted_base', lambda *_: None)
    monkeypatch.setattr(producer.stage_regions, 'read',
                        lambda *_: producer.stage_regions.StageRegion(group, 'fit-whole-line', False))
    monkeypatch.setattr(producer, 'git', lambda *_: pytest.fail('crossed into another stage group'))
    review = tmp_path / 'bundle' / 'review' / 'generation' / 'envelope.json'
    review.parent.mkdir(parents=True)
    review.write_bytes(b'{}')
    out = tmp_path / 'private'
    with pytest.raises(ValueError, match='declaration'):
        producer.assemble(ROOT, 'a' * 40, region, review, 'e' * 64, out, replace=True, retain_previous=True)
    assert not out.exists()


@pytest.mark.parametrize('relative', [producer.DETAIL, producer.OVERVIEW])
def test_changed_contour_refuses_before_creating_output(tmp_path, monkeypatch, packet, relative):
    root, env, pin = packet
    target = root / relative
    target.write_bytes(target.read_bytes() + b' ')
    checkout = tmp_path / 'checkout'
    checkout.mkdir()
    monkeypatch.setattr(producer, 'trusted_base', lambda *_: None)
    monkeypatch.setattr(producer, 'git', lambda *args: '')
    monkeypatch.setattr(producer.stage_regions, 'read', lambda *_: producer.stage_regions.StageRegion(
        'central', 'fit-whole-line', False))
    out = tmp_path / 'not-created'
    with pytest.raises(ValueError, match='contours: output changed'):
        producer.assemble(checkout, '0' * 40, root.name, env, pin, out)
    assert not out.exists()


def test_refuses_contour_receipt_replaced_since_qa(packet):
    root, env, pin = packet
    stage(root, 'contours', 'f' * 64)
    with pytest.raises(ValueError, match='current contours does not match'):
        producer.verified_inputs(env, root.name, pin)


def _region(region_id, west):
    point = {'id': f'{region_id}-point', 'name': 'Point', 'latitude': 34.0, 'longitude': west + 0.1}
    return {'id': region_id, 'name': region_id, 'status': 'preview', 'timezone': 'America/Los_Angeles',
            'fishing_bounds': [west, 33.0, west + 0.5, 34.5], 'forecast_points': [point],
            'default_forecast_point': point['id'], 'marine_zones': {}, 'daily_feed': 'd', 'intelligence_feed': 'i'}


def test_first_pointer_rebuilds_the_fish_brain_door_list(tmp_path):
    # FB02 (tests/test_fish_brain_door.mjs) fails a region PR whose door list still says relief_pointer false.
    tree = tmp_path / 'tree'
    build = tree / producer.FISH_BRAIN_BUILD
    build.parent.mkdir(parents=True)
    build.write_bytes((ROOT / producer.FISH_BRAIN_BUILD).read_bytes())
    for region_id, west in (('alpha-coast', -120.0), ('beta-coast', -119.0)):
        path = tree / 'regions' / region_id / 'region.json'
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps(_region(region_id, west)))
    (tree / 'catalog/advisor').mkdir(parents=True)
    (tree / 'catalog/relief').mkdir()
    subprocess.run(['node', str(build)], cwd=tree, check=True, capture_output=True)
    for args in (('init', '-q'), ('add', '-A'), ('-c', 'user.name=F', '-c', 'user.email=f@example.invalid',
                                                  'commit', '-q', '-m', 'main')):
        subprocess.run(['git', '-C', str(tree), *args], check=True, capture_output=True)
    assert producer.rebuild_fish_brain(tree) == set()  # no new pointer, nothing to carry
    (tree / 'catalog/relief/alpha-coast.json').write_text('{}\n')
    assert producer.rebuild_fish_brain(tree) == {producer.controller.FISH_BRAIN}
    rows = json.loads((tree / producer.controller.FISH_BRAIN).read_text())['regions']
    assert {r['id']: r['relief_pointer'] for r in rows} == {'alpha-coast': True, 'beta-coast': False}
