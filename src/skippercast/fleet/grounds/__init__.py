"""Pro Grounds (private): where professional charter boats fish, by species and season, zone-level only.

Spec: specs/007-pro-grounds-private (ops repo). Everything this package writes is private
operator data under ``$SKIPPERCAST_FLEET_VAR``; nothing here feeds a public file, page or feed.

- ``counts``: polite collection of the publisher's daily per-boat fish counts (no login, low rate,
  conditional-GET cache), parsed into boat-day rows. Internal use only, never republished.
- ``match``: each boat-day matched to its likely registry vessel (name or alias, home landing or port,
  length), or listed as unmatched with the reason. Never a confirmed identity, never shown by name.
- ``zones``: the private zone map for ports without position tracks: CDFW CRFS 1' blocks within the
  matched trips' reach and not wholly inside marine protected areas, scored against an expected-effort
  baseline, shown only with >= 3 boats and >= 3 owners and no zone pair that differences down to fewer.

Commands: ``python -m skippercast.fleet.grounds counts --region <id> --start YYYY-MM-DD --end YYYY-MM-DD
--registry PATH`` and ``... zones --region <id> --area <port region> --crfs-source <catalog id>
--protected-source <catalog id> --registry PATH``. Standard output is counts only (no boat names, dates per boat or vessel ids).
"""
