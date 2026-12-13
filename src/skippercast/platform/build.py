"""Compile reviewed regional configuration into versioned public packages."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
from .launch_points import compile_launch_points
from .contracts import DEFAULT_REGION, REPO, atomic_json, ecology_profile_id, load_catalogs, load_region, read_json, requirement_report, within
from ..pipeline.regulations import validate_bindings, validate_region_binding, regulatory_snapshot
from datetime import datetime, timezone
from .qualified_scope import validate_qualified_scope, qualified_subset_satisfies
from .coasts import compile_coasts
from .sectors import compile_sectors, is_qualified_fishing_target
from .readiness import compile_readiness
from .shoreline import publish_shoreline
from .depth_contours import publish_depth_contours
from .contour_reference import REFERENCE, publish_reference
from .land_water import publish_land_water
from .startup_forms import publish_startup_forms

# RF0835-2: the Chart side files published beside a package (outside the manifest); region.json lists those written.
CHART_FILES = ('depth-contours-overview.geojson', 'depth-contours.geojson', 'land-water-lines.json', 'land-water.json',
               'poster.svg', 'shoreline-overview.geojson', 'shoreline.geojson')


def chart_files(output):
    """The sorted CHART_FILES present as files in `output` (the disk decides, not an earlier build)."""
    return sorted(name for name in CHART_FILES + REFERENCE if (Path(output) / name).is_file())


def target_options(region, targets):
    labels = region.get('target_labels', {})
    if not isinstance(labels, dict):
        raise ValueError('target_labels must be an object')
    if not set(labels) <= set(region['species']) or any(not isinstance(v, str) or not v.strip() or len(v) > 80 for v in labels.values()):
        raise ValueError('Regional target labels must name existing targets')
    return [{'id': ident, **targets[ident], 'name': labels.get(ident, targets[ident]['name'])} for ident in region['species']]


def validate_regional_rules(region, root, now=None):
    """Refuse a region whose legal sources are not reviewed as of ``now`` (default: the current time)."""
    jurisdiction = read_json(within(root, f"jurisdictions/{region['jurisdiction_id']}.json"))
    registry = read_json(within(root / 'dist', jurisdiction['regulations_asset']))
    validate_bindings(jurisdiction, registry)
    validate_region_binding(jurisdiction, registry, region)
    snapshot = regulatory_snapshot({}, now or datetime.now(timezone.utc), registry)
    if snapshot['rules_review_status'] != 'reviewed':
        raise ValueError('Changed regulatory content needs an explicit review decision before publishing')
    region['regulatory_authority_hosts'] = jurisdiction['authority_hosts']


def compile_shore_habitat(root, regions):
    """Reconcile the managed shore layer for each region in this build.

    Reviewed inputs are validated and copied byte for byte, preserving review dates.
    A region without an input must not retain its previous build's shore layer."""
    from .. import validate
    known = {r['id']: r for r in regions}
    copied = set()
    for path in sorted((root / 'catalog/shore-habitat').glob('*.geojson')):
        region = known.get(path.stem)
        if region is None:
            raise ValueError(f'Shore habitat names an unknown or draft region {path.stem}')
        data = read_json(path)
        validate.check('shore-habitat', data)
        if data['regionId'] != region['id'] or any(f['properties']['region'] != region['id'] for f in data['features']):
            raise ValueError(f'Shore habitat {path.name} belongs to another region')
        west, south, east, north = region['bounds']
        points = [p for f in data['features'] for line in f['geometry']['coordinates'] for p in line]
        points += [a['coordinates'] for f in data['features'] for a in f['properties']['access']]
        if not all(west <= x <= east and south <= y <= north for x, y in points):
            raise ValueError(f'Shore habitat {path.name} lies outside the {region["id"]} bounds')
        shutil.copyfile(path, root / 'dist/regions' / region['id'] / 'shore-habitat.geojson')
        copied.add(region['id'])
    # Reconcile only known output names, after processing the current inputs.
    for region_id in sorted(known.keys() - copied):
        output = root.resolve() / 'dist/regions' / region_id
        if output.resolve() != output:
            raise ValueError(f'Shore habitat output directory is not a direct staging path: {region_id}')
        (output / 'shore-habitat.geojson').unlink(missing_ok=True)


def build(root=REPO, now=None):
    """Compile every non-draft region; legal review is judged as of ``now`` (default: the current time)."""
    root = Path(root)
    catalogs = load_catalogs(root)
    needs, sources = catalogs
    entries = []
    published = []
    targets = read_json(root / 'catalog/targets.json')['targets']
    for path in sorted((root / "regions").glob("*/region.json")):
        region = load_region(path.parent.name, root, catalogs=catalogs)
        for key in ('chart_files', 'contour_reference'):
            if key in region:
                raise ValueError(f"{key} is written by the build")
        if region["status"] == "draft":
            continue
        validate_regional_rules(region, root, now)
        if not set(region['species']) <= targets.keys():
            raise ValueError('Every regional selector needs a reviewed target definition')
        region['target_options'] = target_options(region, targets)
        output = root / "dist/regions" / region["id"]
        output.mkdir(parents=True, exist_ok=True)
        ecology_id=ecology_profile_id(region)
        if ecology_id:
            ecology=read_json(within(root/'catalog/ecology',ecology_id+'.json'))
            if region['jurisdiction_id'] not in ecology['jurisdictions'] or not set(region['species'])<=ecology['profiles'].keys():
                raise ValueError('Ecology dossier does not cover this jurisdiction and species set')
            eb=ecology['bounds'];rb=region['fishing_bounds']
            if not (eb[0]<=rb[0]<rb[2]<=eb[2] and eb[1]<=rb[1]<rb[3]<=eb[3]):
                raise ValueError('Ecology evidence cannot silently transfer outside its reviewed geography')
            dossier=read_json(root/'catalog/species.json')
            for profile in ecology['profiles'].values():
                profile['sources']=[p for p in dossier['species'] if p['id'] in profile['source_species']]
                if len(profile['sources'])!=len(profile['source_species']):raise ValueError('Missing species evidence source')
            atomic_json(within(root/'dist',region['assets']['ecology']),{**ecology,'region_id':region['id']})
        # A new region may publish context with explicit empty target collections.
        for key, empty in (("atlas", {"schema_version": 1, "targets": [], "areas": [], "drifts": [], "sources": []}),
                           ("habitats", {"schema_version": 1, "areas": []}),
                           ("bottom_index", {"schema_version": 1, "views": {}, "sources": {}})):
            asset = within(root / "dist", region["assets"][key])
            if not asset.exists() and region["status"] == "preview":
                atomic_json(asset, {**empty, "region_id": region["id"], "note": region["coverage_note"]})
        assets = {}
        for key, value in region["assets"].items():
            if value is None:
                continue
            asset = within(root / "dist", value)
            if not asset.is_file():
                raise ValueError(f"Missing published asset for {region['id']}: {value}")
            assets[key] = {"path": value, "sha256": hashlib.sha256(asset.read_bytes()).hexdigest(), "bytes": asset.stat().st_size}
        # The CUSP shoreline (FE-10) ships beside the package, outside region.assets and the manifest,
        # so v1 offline packs (every manifest asset) stay the same until the v2 Chart reads it.
        publish_shoreline(root, region, output)
        # CI6-13: shelf depth contours from the reviewed survey grids, beside the shoreline (outside the manifest too).
        publish_depth_contours(root, region, output, sources)
        pins = publish_reference(root, region, output, sources, (now or datetime.now(timezone.utc)).date())
        if pins is not None:
            region['contour_reference'] = pins
        # #617: light copies of the atlas, the search plans and the shoreline for the map's first view.
        publish_startup_forms(root, region, output)
        # CI6-01B: the land/water screen for ranked places, derived from that shoreline (docs/land-water-method.md).
        publish_land_water(root, region, output)
        region['chart_files'] = chart_files(output)
        report = requirement_report(region, root, catalogs=catalogs)
        atlas = read_json(within(root / "dist", region["assets"]["atlas"]))
        qualified=validate_qualified_scope(region,atlas,root,catalogs=catalogs)
        if qualified:report['qualified_subset']=qualified
        research_only = bool(atlas["targets"]) and all(
            t.get("research_only") is True and t.get("depth_qualified") is False and t.get("fishing_export") is False
            for t in atlas["targets"])
        if (atlas["targets"] and not report["capabilities"]["surveyed-bottom-targets"]["ready"]
                and not qualified_subset_satisfies(report, qualified) and not research_only):
            raise ValueError("Fishing targets cannot be published before their source requirements are met")
        west, south, east, north = region["fishing_bounds"]
        ids=set()
        for target in atlas["targets"]:
            if target["id"] in ids: raise ValueError("Duplicate target identity")
            ids.add(target["id"])
            if not west <= target["longitude"] <= east or not south <= target["latitude"] <= north:
                raise ValueError("Fishing target lies outside the region's fishing extent")
            if target["neighborhood_depth_ft"][1] > region["boat"]["bottom_depth_limit_ft"]:
                raise ValueError("Target exceeds the configured fishing depth limit")
        report["published_targets"] = len(atlas["targets"])
        qualified_targets = sum(is_qualified_fishing_target(target, atlas) for target in atlas['targets'])
        report['qualified_fishing_targets'] = qualified_targets
        report['published_research_candidates'] = report['published_targets'] - qualified_targets
        # Preserve the legacy field, which counts target coordinates, not surveyed tiles.
        report['qualified_bottom_views'] = qualified_targets
        if research_only:
            report["note"] = region.get("research_only_note") or (
                f"The {len(atlas['targets'])} published coordinates are research-only; none is chart-depth qualified.")
        report["published_bottom_views"] = sum(v["status"] == "surveyed" for v in read_json(within(root / "dist", region["assets"]["bottom_index"]))["views"].values())
        atomic_json(output / "coverage.json", report, kind="coverage")
        atomic_json(output / "region.json", region, kind="region")
        published.append(region)
        receipt = atomic_json(output / "manifest.json", {"schema_version": 1, "region_id": region["id"], "assets": assets}, kind="region-manifest")
        entries.append({"id": region["id"], "name": region["name"], "status": region["status"], "fishing_bounds": region['fishing_bounds'], "discovery_bounds": region.get('map',{}).get('discovery_bounds',region['fishing_bounds']), "config": f"regions/{region['id']}/region.json", "manifest": receipt["sha256"]})
    compile_launch_points(root, published)
    compile_shore_habitat(root, published)
    atomic_json(root / "dist/regions/index.json", {"schema_version": 1, "default_region": DEFAULT_REGION, "regions": entries}, kind="published-regions")
    default = load_region(DEFAULT_REGION, root, catalogs=catalogs)
    validate_regional_rules(default, root, now)
    default['target_options'] = target_options(default, targets)
    (root / "dist/region-default.js").write_text(f"// Generated by skippercast.platform.build; edit regions/{DEFAULT_REGION}/region.json.\nexport default " + json.dumps(default, separators=(",", ":")) + ";\n")
    atomic_json(root / "dist/data/source-catalog.json", {"schema_version": 1, "needs": list(needs.values()), "sources": list(sources.values())})
    if (root / "catalog/species.json").exists():
        shutil.copyfile(root / "catalog/species.json", root / "dist/data/species-evidence.json")
    compile_coasts(root, catalogs=catalogs)
    compile_sectors(root)
    compile_readiness(root)
    return entries


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--root", type=Path, default=REPO)
    print(json.dumps(build(p.parse_args().root), indent=2))
