"""Fetch Open-Meteo Previous Runs for the last 14 completed days (once a day per resort).

Previous Runs gives "what the model forecast N days ahead" for past times, so verification
works from day one, before this project's own archive has filled up.

Output: docs/data/<resort>/previous_runs.json, merged by date across runs (kept all season).
  elevations.<top|mid|base>.<YYYY-MM-DD>.<lead 1..7> = {s: snow cm, r: rain mm, t: max temp C}
Each day is the calendar day in the resort's time zone (00:00 to 23:59).

Usage: python scripts/fetch_previous_runs.py [--resort ID] [--force]
"""
from __future__ import annotations

from datetime import datetime, timedelta

from common import (DATA_DIR, Status, http_get, load_config, local_today, log, parse_args,
                    read_json, select_resorts, setup_logging, utc_iso, write_json)

PREVIOUS_URL = "https://previous-runs-api.open-meteo.com/v1/forecast"
LEVELS = ["top", "mid", "base"]
LEADS = range(1, 8)
DAYS_BACK = 14
VARS = [f"{v}_previous_day{n}" for n in LEADS for v in ("snowfall", "rain", "temperature_2m")]


def fetch_resort(resort: dict, cfg: dict) -> dict:
    s = cfg["settings"]
    primary = s["models"]["primary"]
    els = [resort["elevations"][lvl] for lvl in LEVELS]
    params = {
        "latitude": ",".join([str(resort["lat"])] * len(LEVELS)),
        "longitude": ",".join([str(resort["lon"])] * len(LEVELS)),
        "elevation": ",".join(str(e) for e in els),
        "hourly": ",".join(VARS),
        "models": primary,
        "timezone": s["timezone"],
        "past_days": DAYS_BACK,
        "forecast_days": 1,
    }
    payload = http_get(PREVIOUS_URL, params=params, tag=resort["id"])
    if isinstance(payload, dict):
        raise RuntimeError(payload.get("reason", str(payload)))
    if len(payload) != len(LEVELS):
        raise RuntimeError(f"expected {len(LEVELS)} locations, got {len(payload)}")

    today = local_today(cfg)
    first_day = today - timedelta(days=DAYS_BACK)
    out = {}
    for lvl, loc in zip(LEVELS, payload):
        h = loc["hourly"]
        per_day: dict[str, dict] = {}
        for i, t in enumerate(h["time"]):
            d = datetime.fromisoformat(t).date()
            if d >= today or d < first_day:
                continue  # only completed days in the window
            day = per_day.setdefault(d.isoformat(), {str(n): {"s": [], "r": [], "t": []} for n in LEADS})
            for n in LEADS:
                for key, var in (("s", f"snowfall_previous_day{n}"), ("r", f"rain_previous_day{n}"),
                                 ("t", f"temperature_2m_previous_day{n}")):
                    v = h.get(var, [None] * len(h["time"]))[i]
                    if v is not None:
                        day[str(n)][key].append(v)
        result = {}
        for date_key, leads in per_day.items():
            result[date_key] = {}
            for n, parts in leads.items():
                snow = sum(parts["s"]) if parts["s"] else None
                rain = sum(parts["r"]) if parts["r"] else None
                tmax = max(parts["t"]) if parts["t"] else None
                result[date_key][n] = {"s": snow, "r": rain, "t": tmax}
        out[lvl] = result
    return out


def run(cfg: dict, status: Status, only: str | None, force: bool) -> int:
    for resort in select_resorts(cfg, only):
        rid = resort["id"]
        key = f"{rid}:previous_runs"
        if not status.daily_due(key, force):
            log.info("%s previous runs: already done today (or before %02d:00 local)", rid, 7)
            continue
        try:
            fresh = fetch_resort(resort, cfg)
        except Exception as exc:
            status.fail(rid, "previous_runs", str(exc))
            continue
        path = DATA_DIR / rid / "previous_runs.json"
        existing = read_json(path, {}) or {}
        elevs = existing.get("elevations", {})
        for lvl in LEVELS:
            elevs.setdefault(lvl, {}).update(fresh[lvl])
        write_json(path, {
            "resort": rid,
            "updated_utc": utc_iso(),
            "model": cfg["settings"]["models"]["primary"],
            "window": "calendar day, resort time zone",
            "leads": list(LEADS),
            "elevations_m": resort["elevations"],
            "elevations": elevs,
        })
        status.mark_daily(key)
        status.ok(rid, "previous_runs", f"{len(fresh['top'])} days")
        log.info("%s previous runs written (%d days)", rid, len(fresh["top"]))
    return 0


def main() -> int:
    setup_logging()
    args = parse_args("Fetch Open-Meteo Previous Runs (daily).")
    cfg = load_config()
    status = Status("fetch_previous_runs", cfg)
    try:
        return run(cfg, status, args.resort, args.force)
    finally:
        status.save()


if __name__ == "__main__":
    raise SystemExit(main())
