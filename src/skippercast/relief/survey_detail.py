"""The survey detail stage: a region's reviewed survey-confidence map, in the form the Chart loads.

    region.py survey_detail --region <id> --out <OUT> --scope public

Reads the public zone detail that the current ``zone.public`` receipt attests and the public selection the zone was
built from, each re-hashed against its upstream receipt before use. It then writes
``layers/public/survey-detail/detail.geojson``, derived with ``survey_delivery.detail_document``, and its Brotli wire
under this stage's own receipt. ``package`` lists both with ``--upstream survey_detail:public`` (and refuses a detail
naming a source the release does not credit), and ``survey_gap`` derives the no-survey companion from them.

With ``--reviewed-seams FILE`` (a reviewed ``sc-survey-seams/1`` record, see ``survey_delivery.omit_reviewed_seams``)
the no-survey features that record names are left out, so clip seams between surveyed areas are not shown as a mapped
gap. The record is an input of this stage: it is pinned to the exact zone detail, and editing it rebuilds the stage.

The stage holds (no outputs) when the zone detail or selection changed since its receipt, when either is not this
region's, when a surveyed area does not name exactly one public catalog source, when a seam review does not match this
zone detail, or when the pair exceeds its size bound.
"""
import json
from pathlib import Path

from skippercast.relief import receipts, survey_delivery

SCOPES = ('public',)
UPSTREAM = ('select', 'zone:{scope}')
TARGET = survey_delivery.PREFIX.rstrip('/')
CODE_FILES = ('skippercast.relief.survey_delivery',)
ZONE = 'zone.public'
ZONE_DETAIL = 'layers/public/zone/detail.geojson'
SELECTION = 'select/selection.json'


def _attested(ctx, key, relative):
    """The bytes of an upstream output, only if they still match that upstream's receipt."""
    rows = [row for row in ctx.upstream[key]['outputs'] if row['path'] == relative]
    if len(rows) != 1:
        raise receipts.ReceiptError(f'{key} does not attest {relative}')
    try:
        data = (ctx.region.dir / relative).read_bytes()
    except OSError as exc:
        raise receipts.ReceiptError(f'cannot read {relative}') from exc
    if receipts.sha256_bytes(data) != rows[0]['sha256'] or len(data) != rows[0]['bytes']:
        raise receipts.ReceiptError(f'{key} output changed since its receipt: {relative}')
    return data


def _planned(ctx, role, path):
    """The bytes of a planned input, read once, only if they are the bytes this attempt's receipt pins.

    The runner hashes each planned input into the generation and writes the attempt's receipt before ``build``; a
    file edited after that hash would otherwise be applied under a receipt naming the original bytes.
    """
    try:
        attempt = receipts.read_receipt(ctx.region.receipt_path('survey_detail', ctx.scope)) or {}
    except receipts.ReceiptError:
        attempt = {}
    rows = [row for row in attempt.get('inputs') or () if row.get('role') == role]
    if len(rows) != 1:
        raise receipts.ReceiptError(f'this attempt does not pin one {role} input')
    try:
        data = Path(path).read_bytes()
    except OSError as exc:
        raise receipts.ReceiptError(f'cannot read {role} input') from exc
    if receipts.sha256_bytes(data) != rows[0]['sha256']:
        raise receipts.ReceiptError(f'{role} input changed since this attempt was planned')
    return data


def _source_ids(ctx):
    """Included public selection file id -> catalog source id, from the selection bytes select attests."""
    selection = json.loads(_attested(ctx, 'select', SELECTION).decode('utf-8'))
    if selection['scope'] != 'public' or selection['region'] != ctx.region.id:
        raise receipts.ReceiptError('expected the public selection of this region')
    return {row['id']: row['source_id'] for row in selection['files']
            if row['decision'] == 'included' and row['rights_class'] == 'public'}


def add_arguments(parser):
    parser.add_argument('--reviewed-seams', type=Path,
                        help='reviewed sc-survey-seams/1 record naming no-survey clip seams to leave out')


def plan(ctx):
    if ctx.scope != 'public':
        raise receipts.ReceiptError('the survey detail is public only')
    inputs = [receipts.Input(ctx.region.dir / ZONE_DETAIL, 'zone-detail'),
              receipts.Input(ctx.region.dir / SELECTION, 'selection')]
    if ctx.args.reviewed_seams is not None:
        inputs.append(receipts.Input(ctx.args.reviewed_seams, 'reviewed-seams'))
    return receipts.Plan(inputs, {'codec': 'br:text:q11'})


def build(ctx, out):
    zone = _attested(ctx, ZONE, ZONE_DETAIL)
    sources = _source_ids(ctx)
    omitted = 0
    # A planned input (the runner refuses a missing one first), applied only as the bytes the receipt pins.
    seams = None if ctx.args.reviewed_seams is None else _planned(ctx, 'reviewed-seams', ctx.args.reviewed_seams)
    try:
        detail = survey_delivery.detail_document(zone, ctx.region.id, sources)
        if seams is not None:
            detail, omitted = survey_delivery.omit_reviewed_seams(detail, seams, ctx.region.id,
                                                                  receipts.sha256_bytes(zone))
    except ValueError as exc:
        raise receipts.ReceiptError(str(exc)) from None
    wire = survey_delivery.encode(detail)
    if len(detail) > survey_delivery.DECODED_LIMIT or len(wire) > survey_delivery.WIRE_LIMIT:
        raise receipts.ReceiptError('survey detail exceeds its size bound')
    (out / 'detail.geojson').write_bytes(detail)
    (out / 'detail.geojson.br').write_bytes(wire)
    tiers = {}
    for feature in json.loads(detail)['features']:
        tier = feature['properties']['tier']
        tiers[tier] = tiers.get(tier, 0) + 1
    result = {'features_by_tier': tiers, 'decoded_bytes': len(detail), 'wire_bytes': len(wire)}
    if ctx.args.reviewed_seams is not None:
        result['reviewed_seams_omitted'] = omitted
    return result
