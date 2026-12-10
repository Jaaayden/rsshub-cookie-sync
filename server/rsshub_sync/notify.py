"""notify (part of the RSSHub Cookie Sync server)."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from typing import Optional, Tuple
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .config import RuntimeConfig
from .errors import ProbeError
from .transport import HTTPTransport


ALLOWED_BARK_LEVELS = frozenset(("active", "timeSensitive", "passive"))
ALLOWED_BARK_URLS = frozenset((
    "https://www.zhihu.com/",
    "https://m.weibo.cn/",
    "https://x.com/",
))


def _resolve_timezone(name: str):
    try:
        return ZoneInfo(name)
    except ZoneInfoNotFoundError:
        if name == "Asia/Shanghai":
            return timezone(timedelta(hours=8))
        return None


def _parse_hhmm(value: str) -> Optional[int]:
    if not isinstance(value, str) or len(value) != 5 or value[2] != ":":
        return None
    try:
        hour = int(value[:2])
        minute = int(value[3:])
    except ValueError:
        return None
    if not (0 <= hour <= 23 and 0 <= minute <= 59):
        return None
    return hour * 60 + minute


def is_quiet_hours(config: RuntimeConfig, now_ts: int) -> bool:
    if not getattr(config, "quiet_hours_enabled", False):
        return False
    start = _parse_hhmm(getattr(config, "quiet_hours_start", ""))
    end = _parse_hhmm(getattr(config, "quiet_hours_end", ""))
    if start is None or end is None or start == end:
        return False
    tz = _resolve_timezone(getattr(config, "quiet_hours_timezone", "Asia/Shanghai"))
    if tz is None:
        return False
    local = datetime.fromtimestamp(int(now_ts), tz=tz)
    current = local.hour * 60 + local.minute
    if start < end:
        return start <= current < end
    return current >= start or current < end


class BarkNotifier:
    def __init__(self, config: RuntimeConfig, transport: Optional[HTTPTransport] = None) -> None:
        self.config = config
        self.transport = transport or HTTPTransport()

    def _endpoint_and_key(self) -> Tuple[Optional[str], Optional[str]]:
        if self.config.bark_base_url and self.config.bark_device_key:
            parts = urlsplit(self.config.bark_base_url)
            if parts.scheme != "https" or parts.hostname != "api.day.app" or parts.path not in ("", "/"):
                return None, None
            return "https://api.day.app/push", self.config.bark_device_key
        # Migration-friendly support for a complete https://api.day.app/<key>/
        # URL.  It is parsed in memory and the key is put in the POST body.
        value = self.config.bark_push_url
        if value:
            parts = urlsplit(value)
            if parts.scheme not in ("http", "https") or not parts.netloc:
                return None, None
            path_parts = [item for item in parts.path.split("/") if item]
            if not path_parts:
                return None, None
            key = path_parts[-1]
            if parts.scheme != "https" or parts.hostname != "api.day.app":
                return None, None
            return "https://api.day.app/push", key
        return None, None

    def enabled(self) -> bool:
        endpoint, key = self._endpoint_and_key()
        return bool(endpoint and key)

    def send(
        self,
        title: str,
        body: str,
        *,
        level: str = "active",
        url: Optional[str] = None,
    ) -> bool:
        endpoint, key = self._endpoint_and_key()
        if not endpoint or not key:
            return False
        safe_level = level if level in ALLOWED_BARK_LEVELS else "active"
        body_dict = {
            "device_key": key,
            "title": title[:120],
            "body": body[:1000],
            "level": safe_level,
            "group": "rsshub-cookie-sync",
        }
        if isinstance(url, str) and url in ALLOWED_BARK_URLS:
            body_dict["url"] = url
        payload = json.dumps(
            body_dict,
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode("utf-8")
        try:
            response = self.transport.request(
                endpoint,
                method="POST",
                headers={"Content-Type": "application/json", "Accept": "application/json"},
                body=payload,
                timeout=15.0,
            )
        except ProbeError:
            return False
        return 200 <= response.status < 300


def _append_query(url: str, key: Optional[str]) -> str:
    if not key:
        return url
    parts = urlsplit(url)
    query = parse_qsl(parts.query, keep_blank_values=True)
    query.append(("key", key))
    return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query), parts.fragment))
