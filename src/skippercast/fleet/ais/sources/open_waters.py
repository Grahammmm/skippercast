"""Read-only Open Waters AIS adapter (aiscast /v1/stream at 12535803).

An event's ``msg_type`` is aisstream's type name and its ``message`` the same decoded payload, and a static message
carries the vessel's last known position, so a box subscription delivers it (https://openwaters.io/api/ais/, "Messages
you receive", read 2026-12-22). Names, call signs, types and sizes therefore go through aisstream's own normaliser.
"""
from __future__ import annotations

from dataclasses import astuple, dataclass
from datetime import datetime
import json
import os
from urllib.parse import urlsplit

from .. import ws
from .aisstream import MESSAGE_TYPES, POSITION_TYPES, MalformedMessage, _number, normalise
from .base import AisPosition, AisStatic, Bbox, NotConfigured, Unsupported, bbox_contains, valid_mmsi


@dataclass(frozen=True)
class OpenWatersPosition(AisPosition):
    station: str
    attribution: str


@dataclass(frozen=True)
class OpenWatersStatic(AisStatic):
    """A static record for the Open Waters store; ``source`` is ``open-waters``, whichever feed heard it."""


def valid_endpoint(url: str) -> bool:
    """Require TLS and keep credentials out of the configured URL."""
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return False
    return (parts.scheme == "wss" and bool(parts.hostname) and parts.path == "/v1/stream"
            and parts.username is None and port != 0 and not any(c.isspace() or ord(c) < 32 for c in url)
            and "?" not in url and "#" not in url)


def _frame(raw) -> dict:
    try:
        frame = json.loads(raw)
    except (ValueError, RecursionError):
        raise MalformedMessage("invalid v1 JSON") from None
    if not isinstance(frame, dict):
        raise MalformedMessage("v1 frame is not an object")
    if frame.get("type") == "error":
        raise ws.ProtocolError("Open Waters rejected the stream")
    return frame


def _provenance(frame: dict) -> tuple[str, str, str]:
    """Native source, station and credit line. The documented event has no credit line, so it may be absent."""
    source, station, attribution = frame.get("source"), frame.get("station"), frame.get("attribution")
    if (not isinstance(source, str) or not source.strip() or not isinstance(station, str)
            or not isinstance(attribution, (str, type(None)))):
        raise MalformedMessage("v1 event lacks native provenance")
    return source, station, attribution or ""


def _event_ms(frame: dict) -> int:
    try:
        time = frame.get("time")
        if not isinstance(time, str):
            raise ValueError
        moment = datetime.fromisoformat(time)
        if moment.utcoffset() is None:
            raise ValueError
        return int(moment.timestamp() * 1000)
    except (ValueError, TypeError, OverflowError):
        raise MalformedMessage("invalid v1 event time") from None


def _static(frame: dict) -> OpenWatersStatic | None:
    """The name, call sign, type and size of a static or extended Class B event; ``None`` when it carries none."""
    _provenance(frame)
    mmsi, ts, body = frame.get("mmsi"), _event_ms(frame), frame.get("message")
    if not isinstance(mmsi, int) or not valid_mmsi(mmsi) or not isinstance(body, dict):
        raise MalformedMessage("invalid v1 static")
    kind = frame["msg_type"]
    for record in normalise({"MessageType": kind, "Message": {kind: {**body, "UserID": mmsi}}, "MetaData": {}},
                            received_at=ts, source=OpenWatersSource.id):
        if isinstance(record, AisStatic) and any(value is not None for value in astuple(record)[2:-2]):
            return OpenWatersStatic(*astuple(record))
    return None


def _position(frame: dict) -> OpenWatersPosition:
    source, station, attribution = _provenance(frame)
    mmsi = frame.get("mmsi")
    lat = _number(frame.get("lat"), low=-90, high=90)
    lon = _number(frame.get("lon"), low=-180, high=180)
    if not isinstance(mmsi, int) or not valid_mmsi(mmsi) or lat is None or lon is None:
        raise MalformedMessage("invalid v1 position")
    ts = _event_ms(frame)
    body = frame.get("message")
    body = body if isinstance(body, dict) else {}
    nav = body.get("NavigationalStatus")
    heading = body.get("TrueHeading")
    return OpenWatersPosition(
        mmsi=mmsi, ts=ts, received_at=ts, lat=lat, lon=lon, msg_type=frame["msg_type"], source=source,
        sog=_number(body.get("Sog"), low=0, high=102.2), cog=_number(body.get("Cog"), low=0, high=359.9),
        heading=heading if type(heading) is int and 0 <= heading < 360 else None,
        nav_status=nav if type(nav) is int and 0 <= nav <= 14 else None,
        station=station, attribution=attribution,
    )


def _in_box(bbox: Bbox, frame: dict) -> bool:
    """A static event's last known position is inside the box, or it carries none (the server already matched it)."""
    lat, lon = _number(frame.get("lat"), low=-90, high=90), _number(frame.get("lon"), low=-180, high=180)
    return lat is None or lon is None or bbox_contains(bbox, lat, lon)


class OpenWatersSource:
    id = "open-waters"
    realtime = True

    def __init__(self, *, url, token_env, message_types=MESSAGE_TYPES, environ=None):
        if not valid_endpoint(url):
            raise NotConfigured("invalid Open Waters endpoint")
        self.url = url
        self.token_env = token_env
        self._environ = os.environ if environ is None else environ
        self._types = tuple(kind for kind in message_types if kind in MESSAGE_TYPES)
        self.on_malformed = None

    @staticmethod
    def subscription(bbox: Bbox) -> dict:
        (south, west), (north, east) = bbox
        if not (-90 <= south < north <= 90 and -180 <= west < east <= 180):
            raise ValueError("invalid Open Waters bbox")
        return {"type": "subscribe", "bbox": [[south, west, north, east]]}

    def _records(self, frame: dict) -> tuple[OpenWatersStatic | None, OpenWatersPosition | None]:
        """The static and the position of one event, each read on its own: an extended Class B report whose position is
        missing keeps its name, and one whose static is bad keeps its position. A bad event counts as malformed once."""
        kind, static, position, bad = frame["msg_type"], None, None, None
        carries_static = kind not in ("PositionReport", "StandardClassBPositionReport")
        if carries_static:
            try:
                static = _static(frame)
            except MalformedMessage as error:
                bad = error
        # The provider leaves both coordinates out until it has heard a position: nothing to read, and nothing wrong.
        unheard = carries_static and bad is None and frame.get("lat") is None and frame.get("lon") is None
        if kind in POSITION_TYPES and not unheard:
            try:
                position = _position(frame)
            except MalformedMessage as error:
                bad = bad or error
        if bad is not None and self.on_malformed is not None:
            self.on_malformed(bad)
        return static, position

    async def _open(self):
        token = self._environ.get(self.token_env, "").strip()
        if not token:
            raise NotConfigured("Open Waters token is not set")
        return await ws.connect(self.url, bearer_token=token)

    async def stream(self, bbox: Bbox, mmsis: set[int] | None = None):
        # v1 combines its bbox and MMSI filters with OR. Apply watched-only filtering locally.
        subscription = json.dumps(self.subscription(bbox))
        socket = await self._open()
        try:
            if _frame(await socket.recv()).get("type") != "welcome":
                raise ws.ProtocolError("expected Open Waters welcome")
            await socket.send(subscription)
            while True:
                try:
                    frame = _frame(await socket.recv())
                    if frame.get("type") != "event" or frame.get("msg_type") not in self._types:
                        continue
                except MalformedMessage as error:
                    if self.on_malformed is not None:
                        self.on_malformed(error)
                    continue
                static, position = self._records(frame)
                if position is not None and bbox_contains(bbox, position.lat, position.lon) \
                        and (mmsis is None or position.mmsi in mmsis):
                    yield position
                if static is not None and _in_box(bbox, frame) and (mmsis is None or static.mmsi in mmsis):
                    yield static
        finally:
            await socket.close()

    def history(self, day, bbox, mmsis=None):
        raise Unsupported("Open Waters listener does not request history")
