"""Temporary trusted stage policy for offline tests of both contour modes."""
import json

from skippercast.relief import stage_regions


def declare_stage_region(root, region, mode):
    """Add a Central declaration and source config, deliberately without a release pointer."""
    config = root / 'regions' / region / 'region.json'
    config.parent.mkdir(parents=True, exist_ok=True)
    config.write_text(json.dumps({'id': region}))
    path = root / stage_regions.DECLARATION
    path.parent.mkdir(parents=True, exist_ok=True)
    doc = json.loads(path.read_bytes()) if path.is_file() else {'schema': stage_regions.SCHEMA, 'regions': {}}
    doc['regions'][region] = {'group': 'central', 'contours': mode}
    path.write_text(json.dumps(doc))
    return root
