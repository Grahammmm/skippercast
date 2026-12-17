"""Read-only Open Waters AIS adapter (aiscast /v1/stream at 12535803)."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
import json
import os
from urllib.parse import urlsplit

from .. import ws
from .aisstream import POSITION_TYPES, MalformedMessage, _number
from .base import AisPosition, Bbox, NotConfigured, Unsupported, bbox_contains, valid_mmsi


@dataclass(frozen=True)
class OpenWatersPosition(AisPosition):
    station: str
    attribution: str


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


def _position(frame: dict) -> OpenWatersPosition:
    source, station, attribution = (frame.get(key) for key in ("source", "station", "attribution"))
    if (not isinstance(source, str) or not source.strip() or not isinstance(station, str)
            or not isinstance(attribution, str)):
        raise MalformedMessage("v1 position lacks native provenance")
    mmsi = frame.get("mmsi")
    lat = _number(frame.get("lat"), low=-90, high=90)
    lon = _number(frame.get("lon"), low=-180, high=180)
    if not isinstance(mmsi, int) or not valid_mmsi(mmsi) or lat is None or lon is None:
        raise MalformedMessage("invalid v1 position")
    try:
        time = frame.get("time")
        if not isinstance(time, str):
            raise ValueError
        moment = datetime.fromisoformat(time)
        if moment.utcoffset() is None:
            raise ValueError
        ts = int(moment.timestamp() * 1000)
    except (ValueError, TypeError, OverflowError):
        raise MalformedMessage("invalid v1 event time") from None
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


class OpenWatersSource:
    id = "open-waters"
    realtime = True

    def __init__(self, *, url, token_env, message_types=POSITION_TYPES, environ=None):
        if not valid_endpoint(url):
            raise NotConfigured("invalid Open Waters endpoint")
        self.url = url
        self.token_env = token_env
        self._environ = os.environ if environ is None else environ
        self._position_types = tuple(kind for kind in message_types if kind in POSITION_TYPES)
        self.on_malformed = None

    @staticmethod
    def subscription(bbox: Bbox) -> dict:
        (south, west), (north, east) = bbox
        if not (-90 <= south < north <= 90 and -180 <= west < east <= 180):
            raise ValueError("invalid Open Waters bbox")
        return {"type": "subscribe", "bbox": [[south, west, north, east]]}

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
                    if frame.get("type") != "event" or frame.get("msg_type") not in self._position_types:
                        continue
                    position = _position(frame)
                except MalformedMessage as error:
                    if self.on_malformed is not None:
                        self.on_malformed(error)
                    continue
                if bbox_contains(bbox, position.lat, position.lon) and (mmsis is None or position.mmsi in mmsis):
                    yield position
        finally:
            await socket.close()

    def history(self, day, bbox, mmsis=None):
        raise Unsupported("Open Waters listener does not request history")
