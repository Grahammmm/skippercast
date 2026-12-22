# C3 local viewer (fixture acceptance only)

Not for navigation. Synthetic demonstration, not measured Central Coast bathymetry.
Review required; no semantic acceptance, commercial clearance or publication.

`CoastMvpViewer` is an explicitly selected local viewer, exported by
`packages/coast/src/coast3d/viewer.ts`. The existing Three.js `CoastViewer`,
production routes and its custom binary regional release are unchanged. The
MVP uses the already-pinned MapLibre dependency to decode standard terrain-RGB
and MVT and drape the contours on exaggerated 3D terrain; it does not convert
upstream rasters or duplicate C1/C2 work. The local Vite page that opened held
manifests, its fixture generator and its screenshot tool are in the
commit `c95eada7b2b`.

## Explicit fixture interface, not a canonical manifest

`fixtures/viewer-demo/manifest.json` is a C3-only presentation manifest, validated
in product TypeScript. Required fields are typed by `MvpManifest` in `mvp.ts`:

- `schemaVersion: 1`, region, synthetic boolean; WGS84 bounds and center.
- Camera zoom, XYZ tileZoom, tileSize (256 or 512), relative terrain/contours
  templates (`{z}/{x}/{y}.png` and `.mvt`), and contourLayer.
- Every used source: unique id, label, source URL (HTTPS or null for a fixture),
  explicit attribution, license, datum, resolutionM, permissionRequired.
- Terrain uses Mapbox terrain-RGB: elevation m = -10000 + (R*65536+G*256+B)*0.1.
  The MVT layer is `contours`, with numeric `depth_ft` positive down. Every
  100-ft line is emphasised. No remote styles, glyphs, sprites or basemap.

Attribution uses text nodes, never manifest HTML. Missing rights fails loading;
unresolved for-profit permission is visibly flagged. The warning is persistent,
not inside the collapsible source panel. A non-synthetic manifest is still
explicitly labelled unreviewed. No schema field grants publication clearance.

## Production release manifests (M9, off by default)

Production loads only a release manifest (`admitRelease` in `mvp.ts`): reviewed,
no `publicationHeld` key, a navigation notice, limitations, provenance and every
source cleared with a `catalog/sources.json` `catalogId`, else it is refused with
its reason before any tile request; regions are listed in `web/map/c2-releases.ts`
(off, empty). No producer writes `reviewed`.
