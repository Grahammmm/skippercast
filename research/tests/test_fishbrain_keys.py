"""Synthetic examples for the private research join contract; no records or learned aliases."""

import pytest

from research.lib.fishbrain_keys import PortKey, TaxonKey, port_key, taxon_key


@pytest.mark.parametrize(
    ("label", "expected"),
    [(" Avila ", "port-san-luis"), ("Port San Luis", "port-san-luis"), ("MORRO  BAY", "morro-bay")],
)
def test_departures_are_not_pooled_by_app_region(label, expected):
    # Both departures share the Morro UI region; using that ID would merge two fisheries.
    assert port_key(label) == PortKey(expected)


@pytest.mark.parametrize(
    ("label", "geography", "exception"),
    [
        ("Avila Beach", "morro-bay", "PORT_CONFLICT"),
        ("Morro Bay / Avila", None, "PORT_UNMAPPED"),
        (None, "port-san-luis", "PORT_MISSING"),
    ],
)
def test_wrong_or_missing_departure_cannot_be_filled_from_context(label, geography, exception):
    # Conflicting metadata, an ambiguous combined label or a missing departure cannot be rescued by guesswork.
    assert port_key(label, corroborated_port_id=geography) == PortKey(None, exception)


@pytest.mark.parametrize(
    ("label", "result"),
    [
        ("Rockfish", TaxonKey("rockfish", "group", "rockfish")),
        ("Black rockfish", TaxonKey("black-rockfish", "species", "rockfish")),
        ("Vermilion rockfish", TaxonKey("vermilion-sunset-complex", "complex", "rockfish")),
        ("Lingcod", TaxonKey("lingcod", "species", "lingcod")),
        ("Halibut", TaxonKey("halibut-unspecified", "unspecified", exception="TAXON_UNSPECIFIED")),
        ("Pacific halibut", TaxonKey("pacific-halibut", "species")),
        ("California halibut", TaxonKey("california-halibut", "species", "california-halibut")),
        ("Salmon", TaxonKey("salmon-unspecified", "unspecified", exception="TAXON_UNSPECIFIED")),
        ("Chinook salmon", TaxonKey("chinook-salmon", "species")),
        ("Redtail surfperch", TaxonKey("redtail-surfperch", "species")),
        ("Barred surfperch", TaxonKey("barred-surfperch", "species")),
        ("California halibut?", TaxonKey(None, "unresolved", exception="TAXON_UNMAPPED")),
        (None, TaxonKey(None, "unresolved", exception="TAXON_MISSING")),
    ],
)
def test_taxon_keys_keep_source_resolution_and_pilot_scope(label, result):
    # A generic or qualified label must not become a hard positive for another taxon.
    assert taxon_key(label) == result
