"""The survey_detail stage turns the zone stage's attested detail into the public survey detail the Chart loads.

Believable bugs: a detail that names selection-file ids the Chart does not know (Morro's zone names files, Big Sur's
names catalog ids) so the Chart drops the whole layer; a feature that quietly names an excluded or non-public file;
a surveyed area with two sources, which the Chart refuses; a zone file edited after its receipt; another region's
zone; a detail that only a scratch script could produce, so packaging and survey_gap have no receipted upstream.
"""
from hashlib import sha256
import json

import pytest

from scripts.relief import region as cli
from skippercast.relief import envelope, receipts, survey_delivery as sd, survey_detail
from tests.unit.test_relief_package import REGION, SOURCE, assembly, inputs  # noqa: F401  (fixture and producer chain)

SQUARE = [[[-121.0, 35.0], [-120.5, 35.0], [-120.5, 35.5], [-121.0, 35.0]]]
ZONE_DETAIL = 'layers/public/zone/detail.geojson'
FILES = [  # selection rows as the select stage writes them
    {'id': 'grid-a-1111', 'source_id': 'grid-a', 'decision': 'included', 'rights_class': 'public'},
    {'id': 'grid-a-2222', 'source_id': 'grid-a', 'decision': 'included', 'rights_class': 'public'},
    {'id': 'grid-b-3333', 'source_id': 'grid-b', 'decision': 'included', 'rights_class': 'public'},
    {'id': 'grid-c-4444', 'source_id': 'grid-c', 'decision': 'excluded', 'rights_class': 'public'},
    {'id': 'grid-d-5555', 'source_id': 'grid-d', 'decision': 'included', 'rights_class': 'private'},
    {'id': f'{SOURCE}-6666', 'source_id': SOURCE, 'decision': 'included', 'rights_class': 'public'},
]


def feature(tier, sources):
    props = {'tier': tier, 'sources': list(sources), 'date': None}
    if tier != 'none':
        props.update(grid_m=4.0, source=sources[0] if sources else 'x')
    return {'type': 'Feature', 'geometry': {'type': 'Polygon', 'coordinates': SQUARE}, 'properties': props}


def zone_doc(*features, region=REGION):
    return {'type': 'FeatureCollection', 'region': region, 'navigation': 'NOT FOR NAVIGATION', 'features': list(features)}


def stand_in(region, stage, folder, files, scope=None):
    """A receipted upstream stage that writes ``files`` ({name: bytes}) into ``folder``."""
    def build(out):
        for name, data in files.items():
            (out / name).write_bytes(data)
    digest = sha256(json.dumps(sorted(files), sort_keys=True).encode() + b''.join(files.values())).hexdigest()
    result = receipts.run_stage(receipts.StageRun(region, stage, build, 'f' * 64, scope=scope, target=folder,
                                                  plan=lambda _: receipts.Plan(params={'content': digest})))
    assert result.state in ('ok', 'done'), result.line()


def upstream(region, doc, files=FILES, selection_region=REGION):
    selection = {'region': selection_region, 'scope': 'public', 'files': files}
    stand_in(region, 'select', 'select', {'selection.json': json.dumps(selection).encode()})
    stand_in(region, 'zone', 'layers/public/zone', {'detail.geojson': json.dumps(doc, indent=1).encode()}, scope='public')


def run(region, *args):
    return cli.main([*map(str, args), '--out', str(region.out_root), '--region', region.id])


def detail_of(region):
    verdict = receipts.check(region, 'survey_detail', 'public')
    assert verdict.done, verdict.reason
    assert [row['path'] for row in verdict.receipt['outputs']] == [sd.DECODED_PATH, sd.WIRE_PATH]
    raw = (region.dir / sd.DECODED_PATH).read_bytes()
    pins = {'decoded': {'bytes': len(raw), 'sha256': sha256(raw).hexdigest()}}
    assert sd.check_decoded(region.dir / sd.WIRE_PATH, pins) == raw  # the wire is this detail
    return verdict, raw


def test_stage_names_catalog_sources_and_keeps_everything_else(tmp_path, capsys):
    region = receipts.Region(tmp_path, REGION)
    doc = zone_doc(feature('estimated', ['grid-a-1111']), feature('estimated', ['grid-a-1111', 'grid-a-2222']),
                   feature('estimated', ['grid-b']), feature('none', []))
    upstream(region, doc)
    assert run(region, 'survey_detail', '--scope', 'public') == 0
    verdict, raw = detail_of(region)
    out = json.loads(raw)
    # Selection files become their catalog source (once); a catalog id stays; the no-survey area names nothing.
    assert [f['properties']['sources'] for f in out['features']] == [['grid-a'], ['grid-a'], ['grid-b'], []]
    expected = json.loads(json.dumps(doc))
    for f, sources in zip(expected['features'], [['grid-a'], ['grid-a'], ['grid-b'], []]):
        f['properties']['sources'] = sources
    assert out == expected
    assert raw == (json.dumps(expected, sort_keys=True, separators=(',', ':')) + '\n').encode()
    # Unchanged inputs: a no-op with the same generation.
    assert run(region, 'survey_detail', '--scope', 'public') == 0
    assert receipts.check(region, 'survey_detail', 'public').receipt['generation'] == verdict.receipt['generation']
    capsys.readouterr()


@pytest.mark.parametrize('case, message', [
    ('excluded-file', 'outside the public selection'),
    ('private-file', 'outside the public selection'),
    ('unknown-id', 'outside the public selection'),
    ('two-sources', 'exactly one catalog source'),
    ('no-source', 'exactly one catalog source'),
    ('none-with-source', 'cannot name a source'),
    ('other-region', 'not the morro-bay survey'),
])
def test_stage_holds_on_a_detail_the_chart_could_not_show_honestly(tmp_path, case, message, capsys):
    region = receipts.Region(tmp_path, REGION)
    bad = {'excluded-file': feature('estimated', ['grid-c-4444']), 'private-file': feature('estimated', ['grid-d-5555']),
           'unknown-id': feature('estimated', ['grid-z']), 'two-sources': feature('estimated', ['grid-a-1111', 'grid-b']),
           'no-source': feature('estimated', []), 'none-with-source': feature('none', ['grid-a']),
           'other-region': feature('estimated', ['grid-a'])}[case]
    doc = zone_doc(feature('estimated', ['grid-a']), bad, region='big-sur-coast' if case == 'other-region' else REGION)
    upstream(region, doc)
    assert run(region, 'survey_detail', '--scope', 'public') != 0
    assert message in capsys.readouterr().out
    assert not (region.dir / sd.DECODED_PATH).exists()
    assert not receipts.check(region, 'survey_detail', 'public').done


def test_stage_refuses_a_zone_detail_edited_after_its_receipt(tmp_path, capsys):
    region = receipts.Region(tmp_path, REGION)
    upstream(region, zone_doc(feature('estimated', ['grid-a']), feature('none', [])))
    (region.dir / ZONE_DETAIL).write_bytes(json.dumps(zone_doc(feature('estimated', ['grid-a']))).encode())
    assert run(region, 'survey_detail', '--scope', 'public') != 0
    capsys.readouterr()
    assert not (region.dir / sd.DECODED_PATH).exists()


def test_stage_refuses_another_regions_selection(tmp_path, capsys):
    region = receipts.Region(tmp_path, REGION)
    upstream(region, zone_doc(feature('estimated', ['grid-a'])), selection_region='big-sur-coast')
    assert run(region, 'survey_detail', '--scope', 'public') != 0
    assert 'public selection of this region' in capsys.readouterr().out


@pytest.mark.parametrize('swap', ['selection', 'zone'])
def test_stage_reads_only_the_bytes_its_upstream_receipts_attest(tmp_path, monkeypatch, swap, capsys):
    # The runner checks upstream receipts before planning; a file swapped after that check must not reach the detail.
    region = receipts.Region(tmp_path, REGION)
    upstream(region, zone_doc(feature('estimated', ['grid-a-1111']), feature('none', [])))
    real_plan = survey_detail.plan

    def plan_then_swap(ctx):
        planned = real_plan(ctx)
        if swap == 'selection':  # same ids, a different catalog attribution
            rows = [dict(row, source_id='grid-b') for row in FILES]
            doc = {'region': REGION, 'scope': 'public', 'files': rows}
            (region.dir / 'select/selection.json').write_text(json.dumps(doc))
        else:
            (region.dir / ZONE_DETAIL).write_text(json.dumps(zone_doc(feature('estimated', ['grid-b-3333']))))
        return planned

    monkeypatch.setattr(survey_detail, 'plan', plan_then_swap)
    assert run(region, 'survey_detail', '--scope', 'public') != 0
    out = capsys.readouterr().out
    assert ('select output changed' if swap == 'selection' else 'zone.public output changed') in out
    assert not (region.dir / sd.DECODED_PATH).exists()
    assert not receipts.check(region, 'survey_detail', 'public').done


def test_new_zone_makes_the_detail_stale_until_it_is_rebuilt(tmp_path, capsys):
    region = receipts.Region(tmp_path, REGION)
    upstream(region, zone_doc(feature('estimated', ['grid-a']), feature('none', [])))
    assert run(region, 'survey_detail', '--scope', 'public') == 0
    upstream(region, zone_doc(feature('estimated', ['grid-b']), feature('none', [])))
    assert receipts.check(region, 'survey_detail', 'public').state == 'stale'
    assert run(region, 'survey_detail', '--scope', 'public') == 0
    _, raw = detail_of(region)
    assert [f['properties']['sources'] for f in json.loads(raw)['features']] == [['grid-b'], []]
    capsys.readouterr()


def package_with(region, manifest, *refs):
    doc = json.loads(manifest.read_bytes())
    doc['layer_paths'] = [p for p in doc['layer_paths'] if not sd.is_survey_path(p)] + [sd.DECODED_PATH, sd.WIRE_PATH]
    manifest.write_text(json.dumps(doc, sort_keys=True), encoding='utf-8')
    return run(region, 'package', '--manifest', manifest, '--upstream', 'tiles:public',
               *(arg for ref in refs for arg in ('--upstream', ref)))


def test_chain_zone_to_detail_to_gap_to_release(tmp_path, assembly, capsys):  # noqa: F811
    region, manifest = inputs(tmp_path)
    # The zone names a selection file of the release's own source, as a real zone does.
    upstream(region, zone_doc(feature('estimated', [f'{SOURCE}-6666']), feature('none', [])))
    assert run(region, 'survey_detail', '--scope', 'public') == 0
    _, raw = detail_of(region)
    assert [f['properties']['sources'] for f in json.loads(raw)['features']] == [[SOURCE], []]
    # survey_gap now has a receipted upstream and derives the no-survey companion from it.
    assert run(region, 'survey_gap', '--scope', 'public') == 0
    assert (region.dir / sd.GAP_DECODED_PATH).read_bytes() == sd.gap_document(raw)
    # A detail-only release (a region with no no-survey area, like Big Sur) packages from the receipted stage.
    assert package_with(region, manifest, 'survey_detail:public') == 0
    verdict = receipts.check(region, 'package')
    assert verdict.done, verdict.reason
    release = json.loads((region.dir / 'release' / verdict.receipt['generation'] / 'release.json').read_bytes())
    member = envelope.survey_pointer_member(release)
    wire = (region.dir / sd.WIRE_PATH).read_bytes()
    assert member == {'survey_detail': {'decoded': {'bytes': len(raw), 'sha256': sha256(raw).hexdigest()},
                                        'wire': {'bytes': len(wire), 'sha256': sha256(wire).hexdigest()}}}
    capsys.readouterr()


@pytest.mark.parametrize('with_gap', [False, True], ids=['detail-only', 'with-gap'])
def test_package_refuses_a_detail_the_chart_would_drop(tmp_path, assembly, with_gap, capsys):  # noqa: F811
    # The detail is valid for the selection (grid-a is public and included), but the release credits only SOURCE,
    # so decodeSurveyDetail would refuse the whole layer: packaging must refuse it first.
    region, manifest = inputs(tmp_path)
    upstream(region, zone_doc(feature('estimated', ['grid-a-1111']), feature('none', [])))
    assert run(region, 'survey_detail', '--scope', 'public') == 0
    refs = ['survey_detail:public']
    if with_gap:
        assert run(region, 'survey_gap', '--scope', 'public') == 0
        refs.append('survey_gap:public')
    doc = json.loads(manifest.read_bytes())
    doc['layer_paths'] = [p for p in doc['layer_paths'] if not sd.is_survey_path(p)] + (
        [sd.DECODED_PATH, sd.WIRE_PATH, sd.GAP_DECODED_PATH, sd.GAP_WIRE_PATH] if with_gap else [sd.DECODED_PATH, sd.WIRE_PATH])
    manifest.write_text(json.dumps(doc, sort_keys=True), encoding='utf-8')
    assert run(region, 'package', '--manifest', manifest, '--upstream', 'tiles:public',
               *(arg for ref in refs for arg in ('--upstream', ref))) != 0
    assert 'does not credit' in capsys.readouterr().out
    assert not receipts.check(region, 'package').done


def test_all_estimated_detail_has_no_gap_companion(tmp_path, capsys):
    # Big Sur's case: every part of the zone is surveyed, so survey_gap holds and no hatch can be drawn.
    region = receipts.Region(tmp_path, REGION)
    upstream(region, zone_doc(feature('estimated', ['grid-a']), feature('estimated', ['grid-b'])))
    assert run(region, 'survey_detail', '--scope', 'public') == 0
    assert run(region, 'survey_gap', '--scope', 'public') != 0
    assert not (region.dir / sd.GAP_DECODED_PATH).exists()
    capsys.readouterr()


# Reviewed seams (#3821 gap 1): a clip seam between surveyed areas is left out only when a reviewed record names
# that exact no-survey feature of that exact zone detail. Believable bugs: a geometric guess dropping a real gap,
# a stale review applied to a rebuilt zone, a review that also removes surveyed areas or an unlisted gap.
def shaped(tier, sources, dx):
    f = feature(tier, sources)
    f['geometry'] = {'type': 'Polygon', 'coordinates': [[[x + dx, y] for x, y in SQUARE[0]]]}
    return f


SEAM, REAL_GAP = shaped('none', [], 0.001), shaped('none', [], 0.5)


def seam_review(stage_region, path, **changes):
    zone = (stage_region.dir / ZONE_DETAIL).read_bytes()
    doc = {'schema': sd.SEAMS_SCHEMA, 'region': REGION, 'zone_detail_sha256': sha256(zone).hexdigest(),
           'omit': [{'geometry_sha256': sd.geometry_sha256(SEAM), 'evidence': 'clip seam between two surveyed areas'}],
           'reviewed': 'checker verdict at a test head', **changes}
    path.write_text(json.dumps(doc))
    return path


def test_reviewed_seam_is_left_out_and_everything_else_kept(tmp_path, capsys):
    region = receipts.Region(tmp_path, REGION)
    upstream(region, zone_doc(feature('estimated', ['grid-a']), SEAM, REAL_GAP))
    review = seam_review(region, tmp_path / 'seams.json')
    assert run(region, 'survey_detail', '--scope', 'public', '--reviewed-seams', review) == 0
    verdict, raw = detail_of(region)
    features = json.loads(raw)['features']
    assert [sd.geometry_sha256(f) for f in features] == [sd.geometry_sha256(feature('estimated', [])),
                                                        sd.geometry_sha256(REAL_GAP)]  # the unlisted gap stays
    assert verdict.receipt['metrics']['reviewed_seams_omitted'] == 1
    # The record is an input: unchanged -> no-op; edited -> rebuilt under a new generation.
    assert run(region, 'survey_detail', '--scope', 'public', '--reviewed-seams', review) == 0
    assert receipts.check(region, 'survey_detail', 'public').receipt['generation'] == verdict.receipt['generation']
    seam_review(region, review, reviewed='checker verdict at another head')
    assert run(region, 'survey_detail', '--scope', 'public', '--reviewed-seams', review) == 0
    assert receipts.check(region, 'survey_detail', 'public').receipt['generation'] != verdict.receipt['generation']
    capsys.readouterr()


def test_seam_review_edited_after_planning_is_refused(tmp_path, monkeypatch, capsys):
    # #3892 RETURN 1: the runner hashes the record into the generation and pins it in the attempt's receipt before
    # build; an edit between that hash and build must not be applied under a receipt that names the original bytes.
    region = receipts.Region(tmp_path, REGION)
    upstream(region, zone_doc(feature('estimated', ['grid-a']), SEAM, REAL_GAP))
    review = seam_review(region, tmp_path / 'seams.json')
    real_attested = survey_detail._attested

    def attested_then_edit(ctx, key, relative):  # build has started: the attempt's receipt is on record
        if key == survey_detail.ZONE:
            seam_review(region, review, omit=[{'geometry_sha256': sd.geometry_sha256(REAL_GAP), 'evidence': 'x'}])
        return real_attested(ctx, key, relative)

    monkeypatch.setattr(survey_detail, '_attested', attested_then_edit)
    assert run(region, 'survey_detail', '--scope', 'public', '--reviewed-seams', review) != 0
    assert 'reviewed-seams input changed since this attempt was planned' in capsys.readouterr().out
    assert not (region.dir / sd.DECODED_PATH).exists()
    assert not receipts.check(region, 'survey_detail', 'public').done
    # The next run plans the edited record and applies exactly it: the real gap goes, the seam stays.
    monkeypatch.setattr(survey_detail, '_attested', real_attested)
    assert run(region, 'survey_detail', '--scope', 'public', '--reviewed-seams', review) == 0
    verdict, raw = detail_of(region)
    pinned = [row['sha256'] for row in verdict.receipt['inputs'] if row['role'] == 'reviewed-seams']
    assert pinned == [sha256(review.read_bytes()).hexdigest()]
    assert [sd.geometry_sha256(f) for f in json.loads(raw)['features']] == [sd.geometry_sha256(feature('estimated', [])),
                                                                           sd.geometry_sha256(SEAM)]
    capsys.readouterr()


def test_omitting_the_only_gap_leaves_a_detail_only_region(tmp_path, capsys):
    # South Big Sur's case: its one no-survey feature is clip seams, so the key must not offer 'no survey'.
    region = receipts.Region(tmp_path, REGION)
    upstream(region, zone_doc(feature('estimated', ['grid-a']), SEAM))
    review = seam_review(region, tmp_path / 'seams.json')
    assert run(region, 'survey_detail', '--scope', 'public', '--reviewed-seams', review) == 0
    _, raw = detail_of(region)
    assert {f['properties']['tier'] for f in json.loads(raw)['features']} == {'estimated'}
    assert run(region, 'survey_gap', '--scope', 'public') != 0  # no companion: run the chain with --survey detail
    capsys.readouterr()


@pytest.mark.parametrize('case, message', [
    ('stale-zone', 'another zone detail'),
    ('other-region', "not 'morro-bay'"),
    ('unknown-id', 'not exactly one no-survey feature'),
    ('surveyed-id', 'not exactly one no-survey feature'),
    ('no-evidence', 'needs its evidence'),
    ('no-reviewer', 'who reviewed'),
    ('duplicate', 'distinct'),
    ('empty', 'must list'),
    ('extra-key', 'sc-survey-seams/1 object'),
    ('all-gone', 'no surveyed area'),
    ('missing', 'input missing'),
])
def test_stage_holds_on_a_seam_review_that_does_not_fit_this_zone(tmp_path, case, message, capsys):
    region = receipts.Region(tmp_path, REGION)
    surveyed = feature('estimated', ['grid-a'])
    upstream(region, zone_doc(surveyed, SEAM, REAL_GAP))
    entry = {'geometry_sha256': sd.geometry_sha256(SEAM), 'evidence': 'seam'}
    changes = {'stale-zone': {'zone_detail_sha256': '0' * 64}, 'other-region': {'region': 'big-sur-coast'},
               'unknown-id': {'omit': [dict(entry, geometry_sha256='a' * 64)]},
               'surveyed-id': {'omit': [dict(entry, geometry_sha256=sd.geometry_sha256(surveyed))]},
               'no-evidence': {'omit': [dict(entry, evidence=' ')]}, 'no-reviewer': {'reviewed': ''},
               'duplicate': {'omit': [entry, entry]}, 'empty': {'omit': []}, 'extra-key': {'note': 'x'},
               'all-gone': {}, 'missing': {}}[case]
    review = seam_review(region, tmp_path / 'seams.json', **changes)
    if case == 'all-gone':
        upstream(region, zone_doc(SEAM))
        review = seam_review(region, review)
    if case == 'missing':
        review.unlink()
    assert run(region, 'survey_detail', '--scope', 'public', '--reviewed-seams', review) != 0
    assert message in capsys.readouterr().out
    assert not (region.dir / sd.DECODED_PATH).exists()
    assert not receipts.check(region, 'survey_detail', 'public').done
