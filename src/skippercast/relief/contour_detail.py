"""Prioritise whole metre lines near previously drawn contours, using only the new trace for geometry."""

from bisect import bisect_left, bisect_right
from collections import defaultdict
from heapq import heapify, heappop, heappush
import math

from skippercast.platform import depth_contours as dc


# Chart at maximum zoom displays 512 px tiles at MapLibre z17. Sample the
# 390 x 844 CSS-pixel portrait window at tile centres. Include the open
# band between the phone card and sheet as the user pans across each tile.
# This guides fitting. Real clipping, simplification and paint still need review.
_ZOOM = 18
_TILES = 1 << (_ZOOM - 1)
_PHONE = 422
_PEEK = 241
_HALF = 118
_STRIDE = 4  # Samples per 512 px, including a half-tile shift and the centre.


def _point(lon, lat, *_):
    return (_TILES * (lon + 180) / 360,
            _TILES * (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2)


def _contact_scale(x, y, dx, dy, rx, ry):
    """Smallest uniform window scale that still intersects this nonzero segment.

    A centred rectangle and a segment can separate along x, y, or the
    segment normal. Each axis gives a lower bound on the required scale.
    The normal term is zero for a segment on a ray through the centre.
    """
    left, right = sorted((x, x + dx))
    top, bottom = sorted((y, y + dy))
    normal = abs(x * dy - y * dx) / (rx * abs(dy) + ry * abs(dx))
    return max(max(left, -right) / rx, max(top, -bottom) / ry, normal)


_SCALES = tuple(2**(-i / 100) for i in range(99, -1, -1))
# 390 x 844 English chart. Keep the short-card reference and sample
# the observed top-card heights on both first use and the boat profile.
# Raising Layers leaves the camera halfway between the rounded card edge
# and the original peek sheet, even though the sheet now starts at 365.
_STRIPS = ((_PEEK, 5),) + tuple(
    (camera - top, camera - 365)
    for top in (144.5, 267, 281.5, 298)
    for peek in (611, 587)
    for camera in [(math.floor(top + .5) + peek) / 2]
)


def _layers_mask(x, y, dx, dy, rx, ry, near):
    """Which hundredths still hit the opening above a raised chart sheet?

    A sheet change doesn't move the camera. At window scale s the strip
    is [-rx, rx] x [-ry, -near], all multiplied by s. Intersect
    the x, y and normal constraints. Unlike a centred window, this one
    can enter a segment's range as well as leave it.
    """
    left, right = sorted((x, x + dx))
    top, bottom = sorted((y, y + dy))
    if top >= 0:
        return 0
    lower = max(max(left, -right) / rx, -bottom / ry)
    upper = -top / near
    if lower >= 1 or upper <= _SCALES[0]:
        return 0
    # Orient the normal so its y component is nonnegative.
    dot = y * dx - x * dy
    if dx < 0:
        dot = -dot
    low = -rx * abs(dy) - ry * abs(dx)
    high = rx * abs(dy) - near * abs(dx)
    lower = max(lower, dot / low)
    if high > 0:
        lower = max(lower, dot / high)
    elif high < 0:
        upper = min(upper, dot / high)
    elif dot > 0:
        return 0
    first, stop = bisect_right(_SCALES, lower), bisect_left(_SCALES, upper)
    return (1 << stop) - (1 << first) if first < stop else 0


def _openings(x, y, dx, dy, rx, ry, limit):
    """Use a separate group of bits per strip. At 18 only the last bit matters."""
    if min(y, y + dy) >= 0:
        return 0
    mask = 0
    for top, bottom in _STRIPS:
        bits = _layers_mask(x, y, dx, dy, rx, ry * top / _PEEK, ry * bottom / _PEEK)
        if limit:
            bits >>= len(_SCALES) - 1
        mask = (mask << (1 if limit else len(_SCALES))) | bits
    return mask


def _layers_choices(sheets, earlier, kept, *, fill=False):
    """Prefer crossings that preserve the original fit under the raised sheet."""
    for screen, choices in sheets.items():
        missing = fixed = 0
        for part, mask in choices.items():
            if fill or part in earlier:
                missing |= mask
            if part in kept or (fill and part in earlier):
                fixed |= mask
        missing &= ~fixed
        while missing:
            # A long, costly part can contain every hit of a cheaper
            # crossing. Group views only when their alternatives agree,
            # so the shorter part still gets a vote for those views.
            bit = missing & -missing
            same = missing
            for part, mask in choices.items():
                if fill or part in earlier:
                    same &= mask if mask & bit else ~mask
            for part, mask in choices.items():
                if mask & same == same:
                    yield screen, same, part
            missing &= ~same


def _screens(line, targets=None, *, tiles=False, height=_PHONE, step=1, zoom=_ZOOM, span=1,
             boundaries=None, sheet=None):
    """Projected length in CSS pixels at each camera, including segments with neither endpoint inside.

    Zoom sets the centre grid. A span of two doubles the geographic footprint at those exact
    centres and halves the projected length, as when zooming out one level without panning.
    """
    lengths = defaultdict(float)
    width, height = (256 / step, 256 / step) if tiles else (195 * span, height * span)
    offset = .5 if step > 1 else 0
    scale = step * 2**(zoom - _ZOOM)
    margin, radius = .5 - width * step / 512, height * step / 512
    x, y = _point(*line[0])
    x, y = x * scale + offset, y * scale + offset
    for vertex in line[1:]:
        x0, y0 = x, y
        x, y = _point(*vertex)
        x, y = x * scale + offset, y * scale + offset
        dx, dy = x - x0, y - y0
        length = math.hypot(dx, dy) * 512 / (step * span)
        if not length:
            continue
        # Clip to each column first, then visit just the rows inside that slice.
        for i in range(math.floor(min(x, x0) + margin), math.floor(max(x, x0) - margin) + 1):
            lo, hi = 0., 1.
            if dx:
                a, b = (i + margin - x0) / dx, (i + 1 - margin - x0) / dx
                lo, hi = max(lo, min(a, b)), min(hi, max(a, b))
            if lo >= hi:
                continue
            s, t = y0 + dy * lo, y0 + dy * hi
            first = math.ceil(min(s, t) - .5 - radius)
            last = math.floor(max(s, t) - .5 + radius)
            for j in range(first, last + 1):
                if targets is not None and (i, j) not in targets:
                    continue
                start, stop = lo, hi
                if dy:
                    a, b = (j + .5 - radius - y0) / dy, (j + .5 + radius - y0) / dy
                    start, stop = max(lo, min(a, b)), min(hi, max(a, b))
                if start < stop:
                    lengths[i, j] += length * (stop - start)
                    if boundaries is not None:
                        r = _contact_scale(x0 - (i + .5), y0 - (j + .5), dx, dy, width * step / 512, radius)
                        if r < boundaries.get((i, j), 2):
                            boundaries[i, j] = r
                    if sheet is not None:
                        mask = _openings(x0 - (i + .5), y0 - (j + .5), dx, dy,
                                         width * step / 512, radius, span == 1)
                        if mask:
                            sheet[i, j] = sheet.get((i, j), 0) | mask
    return lengths


def _previous(prior, pier, *, height, step, zoom, level):
    w, s, e, n = prior['provenance']['bounds']
    left, top = _point(w, n)
    right, bottom = _point(e, s)
    offset = 0 if step > 1 else .5
    scale = 2**(zoom - _ZOOM)
    targets = set()
    for feature in prior['features']:
        p = feature['properties']
        if (p['kind'] != 'contour' or p.get('tier') == pier
                or not p['minzoom'] <= level < p.get('maxzoom', _ZOOM + 1)):
            continue
        for line in dc.feature_lines(feature['geometry']):
            for i, j in _screens(line, height=height, step=step, zoom=zoom):
                if (left * scale <= i / step + offset < right * scale
                        and top * scale <= j / step + offset < bottom * scale):
                    targets.add((i, j))
    return targets


def _options(prior, pier, features, bands, kept, *, height=_PHONE, step=1, zoom=_ZOOM, level=None, span=1,
             target=100, intervals=None, sheets=None, scales=None):
    level = zoom if level is None else level
    # When zooming out, keep the original phone centre even if the old
    # line lay outside its narrower open band at maximum zoom.
    previous = _previous(prior, pier, height=_PHONE if span > 1 else height, step=step, zoom=zoom, level=level)
    if not previous:
        return
    fixed, candidates = defaultdict(float), defaultdict(dict)
    for parts in bands.values():
        for i, j in parts:
            feature = features[i]
            if feature['properties']['minzoom'] > level:
                continue
            line = feature['geometry']['coordinates'][j]
            boundaries = {} if intervals is not None else None
            # An entire loop below one CSS pixel can disappear during
            # simplification. Don't let it stand in for a larger crossing.
            sheet = {} if sheets is not None and (scales is None or scales[i, j][0] <= level) else None
            lengths = _screens(line, previous, height=height, step=step, zoom=zoom,
                               span=span, boundaries=boundaries, sheet=sheet)
            if sheet:
                for screen, mask in sheet.items():
                    sheets[screen][i, j] = mask
            if boundaries:
                for screen, distance in boundaries.items():
                    intervals[screen][i, j] = distance
            if (i, j) in kept:
                for screen, length in lengths.items():
                    fixed[screen] += length
            elif lengths:
                for screen, length in lengths.items():
                    candidates[screen][i, j] = length
    for screen, options in candidates.items():
        # Prefer a visible stretch over a grazing crossing. If all parts
        # are shorter, keep the best available opportunity.
        centre = step == 1 or all(k % step == step // 2 for k in screen)
        # At intermediate zooms spend first on an empty view. Prefer
        # a substantial line if affordable, with a shorter fallback.
        standard = 16 if centre else 8
        floor = min(target if span > 1 and height == _PHONE else standard, max(options.values()))
        if fixed[screen] < (min(1, floor) if span > 1 else floor):
            yield screen, [part for part, length in options.items() if length >= floor]


def _lasting(intervals, earlier, kept):
    """Prefer a line lasting as far into the next zoom as the original fit.

    For a fixed phone centre the visible rectangles nest until the next
    integer eligibility threshold. The closest part in the original fit
    sets the target, capped at the last hundredth in this interval. A
    frozen crossing can already meet that target.
    """
    for screen, choices in intervals.items():
        drawn = earlier.intersection(choices)
        if not drawn:
            continue
        last = max(2**(-.99), min(choices[p] for p in drawn))
        if any(choices[p] <= last for p in kept.intersection(choices)):
            continue
        for part, edge in choices.items():
            if edge <= last:
                yield screen, part


def _offset_sheets(prior, pier, features, bands, scales):
    """Sample pans onto prior lines between tile centres at the last fractional zooms."""
    level = _ZOOM - 1
    offset = set()
    for feature in prior['features']:
        p = feature['properties']
        if (p['kind'] != 'contour' or p.get('tier') == pier
                or not p['minzoom'] <= level < p.get('maxzoom', _ZOOM + 1)):
            continue
        for line in dc.feature_lines(feature['geometry']):
            # Odd indices in both axes land a quarter tile from the centre.
            offset.update((x, y) for x, y in _screens(line, tiles=True, step=_STRIDE) if x % 2 and y % 2)
    sheets = defaultdict(dict)
    if offset:
        for parts in bands.values():
            for i, j in parts:
                feature = features[i]
                if (feature['properties']['minzoom'] > level
                        or (scales is not None and scales[i, j][0] > level)):
                    continue
                sheet = {}
                _screens(feature['geometry']['coordinates'][j], offset, step=_STRIDE,
                         height=_PEEK, span=2, sheet=sheet)
                for screen, mask in sheet.items():
                    sheets[screen][i, j] = mask
    return sheets


def preferred(prior, pier, features, bands, kept, cost, available, former=(), *, scales=None):
    """Rank optional whole parts. These are priorities, never coverage requirements.

    At maximum zoom, heavily favour a first line at an old phone centre.
    If single choices alone would leave under an eighth for shallow steps
    and panning, balance the centre benefit against those other uses. The
    estimate includes wrappers, so it can overstate the shared cost. Only
    the caller's exact serialized additions can spend bytes.
    """
    pans = defaultdict(dict)
    sole = set()
    centres = []
    earlier = set(former)
    for height in (_PHONE, _PEEK, _HALF):
        sheets = defaultdict(dict) if earlier and height == _PEEK else None
        for screen, parts in _options(prior, pier, features, bands, kept, height=height, step=_STRIDE,
                                      sheets=sheets, scales=scales):
            centre = all(k % _STRIDE == _STRIDE // 2 for k in screen)
            if centre and height != _HALF:
                if height == _PHONE and len(parts) == 1:
                    sole.add(parts[0])
                centres.append((height, screen, parts))
                continue
            # A smaller aperture at the centre and half-tile pans
            # outrank denser samples, which already have more votes.
            if centre:
                weight = 128
            elif height == _PHONE and all(k % 2 == 0 for k in screen):
                weight = 32
            else:
                weight = 8
            for part in parts:
                pans[part][height, screen] = weight
        if sheets:
            for screen, mask, part in _layers_choices(sheets, earlier, kept):
                centre = all(k % _STRIDE == _STRIDE // 2 for k in screen)
                pans[part]['layers', _ZOOM, screen, mask] = 1024 if centre else 128
            central_sheets = {p: choices for p, choices in sheets.items()
                              if all(k % _STRIDE == _STRIDE // 2 for k in p)}
            for screen, mask, part in _layers_choices(central_sheets, earlier, kept, fill=True):
                pans[part]['layers', _ZOOM, screen, mask] = 128
    tight = sum(cost(*part) for part in sorted(sole)) > available * 7 / 8
    central = 2048 if tight else 131072
    # Under pressure protect a view the initial fit already served.
    # This bonus follows the view, so any eligible whole part can win.
    previous = earlier if tight else set()
    for height, screen, parts in centres:
        multiplier = 1 if previous.isdisjoint(parts) else 16
        for part in parts:
            pans[part][height, screen] = multiplier * (central if height == _PHONE else central // 4)
    # Hold the camera at each maximum-zoom phone centre as the user
    # zooms out. Sampling only the lower zooms' own tile centres misses
    # these views. A wider footprint covers more cameras, so scale its
    # influence down with area. Keep each zoom's vote distinct.
    for view in (17.99, 17.5, 17, 16, 15):
        level = int(view)
        for height in (_PHONE, _PEEK):
            intervals = defaultdict(dict) if earlier and level == view else None
            sheets = defaultdict(dict) if intervals is not None and height == _PEEK else None
            for screen, parts in _options(prior, pier, features, bands, kept, height=height,
                                          level=level, span=2**(_ZOOM - view),
                                          target=16 if tight else 100, intervals=intervals, sheets=sheets,
                                          scales=scales):
                weight = (1024 if height == _PHONE else 512) // 4**(17 - level)
                if not previous.isdisjoint(parts):
                    weight *= 16
                for part in parts:
                    pans[part][height, view, screen] = weight
            if intervals:
                for screen, part in _lasting(intervals, earlier, kept):
                    pans[part]['zoom', height, level, screen] = 8192
            if sheets:
                for screen, mask, part in _layers_choices(sheets, earlier, kept):
                    pans[part]['layers', level, screen, mask] = 1024
                for screen, mask, part in _layers_choices(sheets, earlier, kept, fill=True):
                    pans[part]['layers', level, screen, mask] = 128
    for zoom in (15, 16, 17):
        for screen, parts in _options(prior, pier, features, bands, kept, height=_PEEK, zoom=zoom):
            for part in parts:
                pans[part][zoom, screen] = 32
    if not tight:
        # Pans can put the visible strip between the sampled cameras.
        # When there is room, prioritise former shallow lines in
        # distinct 64 px cells, just smaller than the narrowest opening.
        for i, j in sorted(earlier):
            feature = features[i]
            if feature['properties']['depth_m'] <= 10 and feature['properties']['minzoom'] <= _ZOOM:
                line = feature['geometry']['coordinates'][j]
                for cell, length in _screens(line, tiles=True, step=8).items():
                    if length >= 8:
                        pans[i, j]['shallow', cell, feature['properties']['depth_m']] = 8
    if earlier:
        # A pan can hide the centre crossing under the raised sheet.
        # Use the existing pan weights, favouring a previously drawn part.
        sheets = _offset_sheets(prior, pier, features, bands, scales)
        for screen, mask, part in _layers_choices(sheets, earlier, kept, fill=True):
            pans[part]['offset', screen, mask] = 32
        for screen, mask, part in _layers_choices(sheets, earlier, kept):
            pans[part]['offset', screen, mask] = 128
    if not pans:
        return
    yield from _remaining(features, bands, kept, cost, pans)


def _steps(line, depth, zoom, long):
    """Reward a first shallow line and a distinct 1–10 m step at both detail scales."""
    # One z15 tile spans 64 z18 tiles. Give its first shallow line
    # priority, then reward distinct depths with a visible stretch.
    parents = defaultdict(float)
    for (i, j), pixels in _screens(line, tiles=True).items():
        if pixels >= 1:
            yield (18, i, j, None), 96
        if pixels >= 11:
            yield (18, i, j, depth), 4
        if pixels >= 100:
            long.append((18, i, j))
        if zoom <= 15:
            parents[i >> 3, j >> 3] += pixels / 8
    for (i, j), pixels in parents.items():
        if pixels >= 1:
            yield (15, i, j, None), 16384
        if pixels >= 11:
            # Balance the additional camera votes with distinct metre
            # steps at the widest scale where those steps are useful.
            yield (15, i, j, depth), 192
        if pixels >= 100:
            long.append((15, i, j))


def _pairs(spans, pending):
    """Prefer one inexpensive adjacent pair per tile with 100 px from each part."""
    for tile, depths in spans.items():
        pairs = [(part[0] + depths[d + 1][0], part, depths[d + 1])
                 for d, part in depths.items() if d + 1 in depths]
        if pairs:
            _, first, second = min(pairs)
            for size, i, j in (first, second):
                if size:
                    # Either part may be too costly. Never treat an offer
                    # as a guarantee that the pair survives the byte fit.
                    pending[i][j][1][tile, i] = 512 if tile[0] == 15 else 48


def _remaining(features, bands, covered, cost, pans):
    """Lazy weighted set cover. The caller updates covered only on a successful fit."""
    done = set()
    pending = defaultdict(dict)
    opened = set()
    spans = defaultdict(dict)
    for parts in bands.values():
        for i, j in parts:
            f = features[i]
            props = f['properties']
            zoom, depth = props['minzoom'], props['depth_m']
            if zoom > _ZOOM:
                continue
            steps = pans.get((i, j), {})
            long = []
            if depth <= 10:
                steps.update(_steps(f['geometry']['coordinates'][j], depth, zoom, long))
            if (i, j) in covered:
                done.update(steps)
                size = 0
            elif steps:
                size = cost(i, j)
                pending[i][j] = size, steps
            for tile in long:
                option = size, i, j
                spans[tile][depth] = min(option, spans[tile].get(depth, option))
    _pairs(spans, pending)
    queue = [(size / sum(steps.values()), i, j, size)
             for i, group in pending.items() for j, (size, steps) in group.items()]
    heapify(queue)
    while queue:
        price, i, j, size = heappop(queue)
        if j not in pending[i] or size != pending[i][j][0]:
            continue
        _, steps = pending[i][j]
        reward = sum(w for key, w in steps.items() if key not in done)
        if not reward:
            del pending[i][j]
            continue
        if size / reward > price:
            heappush(queue, (size / reward, i, j, size))
            continue
        del pending[i][j]
        yield i, j
        if (i, j) not in covered:
            continue
        done.update(steps)
        if i in opened:
            continue
        # The first accepted part pays the feature header. Its siblings
        # can move ahead in the heap, so refresh their prices immediately.
        opened.add(i)
        for k, (old, other) in pending[i].items():
            new = cost(i, k)
            if new < old:
                pending[i][k] = new, other
                heappush(queue, (new / sum(other.values()), i, k, new))
