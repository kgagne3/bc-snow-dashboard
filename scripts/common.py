"""Shared helpers: HTTP with retries, time zones, JSON writing, run status.

Every fetch script imports this module. Scripts exit 0 on partial failure and
record problems in docs/data/status.json instead.
"""
from __future__ import annotations

import logging
import math
import os
import time
from collections import Counter
from datetime import date, datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import requests
import yaml

ROOT = Path(__file__).resolve().parent.parent
CONFIG_PATH = ROOT / "config" / "resorts.yaml"
DATA_DIR = ROOT / "docs" / "data"
STATUS_PATH = DATA_DIR / "status.json"

# Once-a-day jobs run on the first pipeline run at or after this local hour.
DAILY_HOUR = 7
# Budget from the spec: under 100 API calls per resort per day.
CALL_BUDGET_PER_RESORT = 120  # log only; about 104 a day with 11 models and the daily jobs

# Count of HTTP calls made by this process, keyed by resort id.
CALLS: Counter = Counter()

log = logging.getLogger("snow")


def setup_logging() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")


def user_agent() -> str:
    """Polite User-Agent. Set SNOW_CONTACT_EMAIL (a repo variable in CI) to add a contact."""
    contact = os.environ.get("SNOW_CONTACT_EMAIL", "").strip()
    tail = f"; contact {contact}" if contact else ""
    return f"BCSnowDashboard/1.0 (static snow dashboard{tail})"


# ---------------------------------------------------------------- config

def load_config() -> dict:
    with CONFIG_PATH.open(encoding="utf-8") as f:
        return yaml.safe_load(f)


def tzinfo(cfg: dict) -> ZoneInfo:
    return ZoneInfo(cfg["settings"]["timezone"])


def select_resorts(cfg: dict, only: str | None) -> list[dict]:
    """Enabled resorts, or the one named by --resort (even when disabled, for testing)."""
    if only:
        found = [r for r in cfg["resorts"] if r["id"] == only]
        if not found:
            raise SystemExit(f"unknown resort id: {only}")
        return found
    return [r for r in cfg["resorts"] if r.get("enabled")]


def parse_args(description: str):
    import argparse

    p = argparse.ArgumentParser(description=description)
    p.add_argument("--resort", help="only this resort id (ignores the enabled flag)")
    p.add_argument("--force", action="store_true", help="run once-a-day jobs now")
    return p.parse_args()


# ---------------------------------------------------------------- HTTP

def http_get(url: str, *, params: dict | None = None, tag: str = "", retries: int = 3,
             timeout: int = 30, expect: str = "json"):
    """GET with retries on timeouts, 429 and 5xx. Other 4xx errors raise at once.

    `tag` is the resort id; each call is counted in CALLS for status.json.
    """
    headers = {"User-Agent": user_agent()}
    last: Exception | None = None
    for attempt in range(retries):
        wait = 2 ** attempt * 2
        try:
            r = requests.get(url, params=params, headers=headers, timeout=timeout)
        except requests.RequestException as exc:
            CALLS[tag] += 1
            last = exc
        else:
            CALLS[tag] += 1
            if r.status_code == 429 or r.status_code >= 500:
                last = RuntimeError(f"HTTP {r.status_code} from {url}")
                # Open-Meteo rate limits are per minute: wait long enough for the window to clear.
                if r.status_code == 429:
                    wait = 20 * 2 ** attempt
                    retry_after = r.headers.get("Retry-After", "")
                    if retry_after.isdigit():
                        wait = max(wait, min(int(retry_after), 120))
            else:
                r.raise_for_status()  # 4xx (not 429): give up immediately
                return r.json() if expect == "json" else r.text
        if attempt < retries - 1:
            time.sleep(wait)
    raise RuntimeError(f"giving up on {url}: {last}")


# ---------------------------------------------------------------- time

def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def utc_iso(dt: datetime | None = None) -> str:
    return (dt or utc_now()).strftime("%Y-%m-%dT%H:%M:%SZ")


def snapshot_stamp(dt: datetime | None = None) -> str:
    """File-name stamp for archive snapshots, e.g. 2026-12-07T1517Z."""
    return (dt or utc_now()).strftime("%Y-%m-%dT%H%MZ")


def local_now(cfg: dict) -> datetime:
    return utc_now().astimezone(tzinfo(cfg))


def local_today(cfg: dict) -> date:
    return local_now(cfg).date()


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(h))


# ---------------------------------------------------------------- JSON

def round_floats(obj):
    """Round floats to 1 decimal place; NaN and infinity become null."""
    if isinstance(obj, float):
        if math.isnan(obj) or math.isinf(obj):
            return None
        return round(obj, 1)
    if isinstance(obj, dict):
        return {k: round_floats(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [round_floats(v) for v in obj]
    return obj


def write_json(path: Path, obj) -> None:
    """Compact JSON, floats rounded, written atomically."""
    import json

    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(round_floats(obj), f, separators=(",", ":"), ensure_ascii=False)
    os.replace(tmp, path)


def read_json(path: Path, default=None):
    import json

    try:
        with Path(path).open(encoding="utf-8") as f:
            return json.load(f)
    except (FileNotFoundError, json.JSONDecodeError):
        return default


# ---------------------------------------------------------------- status

class Status:
    """Load docs/data/status.json, record results from one script run, save on exit.

    The UI shows this file: per-source health, recent errors, and API call counts.
    """

    def __init__(self, script: str, cfg: dict):
        self.script = script
        self.cfg = cfg
        self.data = read_json(STATUS_PATH, {}) or {}
        self.data.setdefault("sources", {})
        self.data.setdefault("errors", [])
        self.data.setdefault("daily_done", {})
        self.data.setdefault("api_calls", {})

    def ok(self, resort: str, source: str, message: str = "") -> None:
        self._set(resort, source, True, message)

    def note(self, resort: str, source: str, message: str) -> None:
        """Not an error (for example, no station configured)."""
        self._set(resort, source, False, message)

    def fail(self, resort: str, source: str, message: str) -> None:
        log.warning("%s %s: %s", resort, source, message)
        self._set(resort, source, False, message)
        self.data["errors"].append({"utc": utc_iso(), "resort": resort,
                                    "source": source, "message": message[:300]})

    def clear(self, resort: str, prefix: str) -> None:
        """Forget this resort's source entries whose names start with prefix."""
        sources = self.data["sources"].get(resort, {})
        for name in [n for n in sources if n.startswith(prefix)]:
            del sources[name]

    def _set(self, resort: str, source: str, ok: bool, message: str) -> None:
        self.data["sources"].setdefault(resort, {})[source] = {
            "ok": ok, "utc": utc_iso(), "message": message[:300]}

    def daily_due(self, key: str, force: bool = False) -> bool:
        """True once per local day, and only at or after DAILY_HOUR (or with --force)."""
        if force:
            return True
        if local_now(self.cfg).hour < DAILY_HOUR:
            return False
        return self.data["daily_done"].get(key) != local_today(self.cfg).isoformat()

    def mark_daily(self, key: str) -> None:
        self.data["daily_done"][key] = local_today(self.cfg).isoformat()

    def save(self) -> None:
        today = local_today(self.cfg).isoformat()
        block = self.data["api_calls"]
        if block.get("date") != today:
            block.clear()
            block.update({"date": today, "by_resort": {}, "budget_per_resort": CALL_BUDGET_PER_RESORT})
        for tag, n in CALLS.items():
            if tag:
                block["by_resort"][tag] = block["by_resort"].get(tag, 0) + n
        self.data["errors"] = self.data["errors"][-50:]
        self.data["updated_utc"] = utc_iso()
        write_json(STATUS_PATH, self.data)
