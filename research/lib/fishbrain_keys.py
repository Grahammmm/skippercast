"""Versioned research keys for structured departure-port and taxon fields.

This vocabulary uses public place and common taxon names, not catch values,
landing names, or language from a report. Never infer a departure from an app
region, landing, boat name, or nearest forecast point. These keys do not assert
report completeness, actual target choice, or eligibility for retention.
"""

from dataclasses import dataclass
from typing import Literal

KEYS_VERSION = "fishbrain-keys-v1"


def _name(value: str | None) -> str:
    # Whole-label matching; do not strip qualifiers, punctuation, or substrings.
    return " ".join((value or "").casefold().split())


_PORTS = {
    "morro bay": "morro-bay",
    "port san luis": "port-san-luis",
    "avila": "port-san-luis",
    "avila beach": "port-san-luis",
    "port san luis · avila beach": "port-san-luis",
}


@dataclass(frozen=True)
class PortKey:
    key: str | None
    exception: Literal["PORT_MISSING", "PORT_UNMAPPED", "PORT_CONFLICT"] | None = None


def port_key(departure: str | None, *, corroborated_port_id: str | None = None) -> PortKey:
    """Map a declared departure; refuse disagreement with an independently resolved port.

    corroborated_port_id must be a port identity from approved source geography,
    never a UI region ID or a copy of the departure field.
    """
    label = _name(departure)
    if not label:
        return PortKey(None, "PORT_MISSING")
    key = _PORTS.get(label)
    if key is None:
        return PortKey(None, "PORT_UNMAPPED")
    if corroborated_port_id is not None and corroborated_port_id != key:
        return PortKey(None, "PORT_CONFLICT")
    return PortKey(key)


@dataclass(frozen=True)
class TaxonKey:
    key: str | None
    resolution: Literal["species", "group", "complex", "unspecified", "unresolved"]
    morro3_target: Literal["rockfish", "lingcod", "california-halibut"] | None = None
    exception: Literal["TAXON_MISSING", "TAXON_UNMAPPED", "TAXON_UNSPECIFIED"] | None = None


# Do not use morro3_target to sum group totals and constituent counts. W03
# owns overlap quarantine/reconciliation per physical outing and disposition.
_ROCKFISH = {
    "blue rockfish": "blue-rockfish",
    "black rockfish": "black-rockfish",
    "copper rockfish": "copper-rockfish",
    "gopher rockfish": "gopher-rockfish",
    "canary rockfish": "canary-rockfish",
    "bocaccio": "bocaccio",
    "yelloweye rockfish": "yelloweye-rockfish",
}
_SPECIES = {
    "cabezon": "cabezon",
    "kelp greenling": "kelp-greenling",
    "white seabass": "white-seabass",
    "yellowtail": "yellowtail",
    "california yellowtail": "yellowtail",
    "kelp bass": "kelp-bass",
    "calico bass": "kelp-bass",
    "kelp (calico) bass": "kelp-bass",
    "barred sand bass": "barred-sand-bass",
    "california sheephead": "california-sheephead",
    "pacific barracuda": "pacific-barracuda",
    "california barracuda": "pacific-barracuda",
    "pacific bonito": "pacific-bonito",
    "barred surfperch": "barred-surfperch",
    "redtail surfperch": "redtail-surfperch",
    "striped bass": "striped-bass",
    "striped bass (ocean/surf)": "striped-bass",
    "albacore": "albacore",
    "albacore tuna": "albacore",
    "pacific bluefin tuna": "pacific-bluefin-tuna",
    "dungeness crab": "dungeness-crab",
    "market squid": "market-squid",
    "pacific halibut": "pacific-halibut",
    "chinook salmon": "chinook-salmon",
}
_TAXA = {
    **{label: TaxonKey(key, "species", "rockfish") for label, key in _ROCKFISH.items()},
    **{label: TaxonKey(key, "species") for label, key in _SPECIES.items()},
    "rockfish": TaxonKey("rockfish", "group", "rockfish"),
    "lingcod": TaxonKey("lingcod", "species", "lingcod"),
    "california halibut": TaxonKey("california-halibut", "species", "california-halibut"),
    "halibut": TaxonKey("halibut-unspecified", "unspecified", exception="TAXON_UNSPECIFIED"),
    "salmon": TaxonKey("salmon-unspecified", "unspecified", exception="TAXON_UNSPECIFIED"),
    "rock crab": TaxonKey("rock-crab", "group"),
    "rock crab (red, yellow, brown)": TaxonKey("rock-crab", "group"),
    **dict.fromkeys(
        ("vermilion rockfish", "vermilion/sunset complex", "vermilion rockfish (vermilion/sunset complex)"),
        TaxonKey("vermilion-sunset-complex", "complex", "rockfish"),
    ),
}


def taxon_key(label: str | None) -> TaxonKey:
    """Return the finest supported key; never use a pilot target to disambiguate it."""
    name = _name(label)
    if not name:
        return TaxonKey(None, "unresolved", exception="TAXON_MISSING")
    return _TAXA.get(name) or TaxonKey(None, "unresolved", exception="TAXON_UNMAPPED")
