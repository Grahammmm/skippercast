"""Pro Grounds (private): where professional charter boats fish, by species and season, zone-level only.

Spec: specs/007-pro-grounds-private (AgentOrange). Everything this package writes is private
operator data under ``$SKIPPERCAST_FLEET_VAR``; nothing here feeds a public file, page or feed.

- ``counts``: polite collection of the publisher's daily per-boat fish counts (no login, low rate,
  conditional-GET cache), parsed into boat-day rows. Internal use only, never republished.
- ``match``: each boat-day matched to a known registry vessel (name or alias, landing, port,
  length), or listed as unmatched with the reason.

Command: ``python -m skippercast.fleet.grounds counts --region <id> --start YYYY-MM-DD --end YYYY-MM-DD
--registry PATH [--boat-pages]``. Standard output is counts only (no boat names, dates per boat or vessel ids).
"""
