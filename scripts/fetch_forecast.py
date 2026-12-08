"""Fetch 16-day hourly forecasts from Open-Meteo for each enabled resort.

One call per resort per model. The three elevations are fetched in the same call
by repeating lat/lon once per elevation. Output:
  docs/data/<resort>/latest.json
  docs/data/<resort>/archive/<YYYY-MM-DDTHHMMZ>.json   (snapshot of the same run, pruned after 7 days)
  docs/data/<resort>/history/<YYYY-MM-DD>.json         (first run of each local day from 07:00, kept)

Usage: python scripts/fetch_forecast.py [--resort ID]
"""
from __future__ import annotations

import math
from datetime import datetime, time, timedelta

from common import (DAILY_HOUR, DATA_DIR, Status, http_get, load_config, local_now, log, parse_args,
                    select_resorts, setup_logging, snapshot_stamp, utc_iso, utc_now, write_json)

FORECAST_URL = "https://api.open-meteo.com/v1/forecast"
ENSEMBLE_URL = "https://ensemble-api.open-meteo.com/v1/ensemble"
ENSEMBLE_PREFIX = "ens:"  # "ens:gfs_seamless" means the GFS ensemble, averaged over its members
HOURLY = [
    "temperature_2m", "apparent_temperature", "relative_humidity_2m", "precipitation",
    "rain", "snowfall", "freezing_level_height", "wind_speed_10m", "wind_direction_10m",
    "wind_gusts_10m", "weather_code",
]
LEVELS = ["top", "mid", "base"]
PAST_DAYS = 2  # gives yesterday's columns in the table


def ensemble_mean(h: dict) -> dict:
    """Average the control run and every member at each hour, so an ensemble reads like one model.

    Wind direction is averaged as a unit vector (so 350 and 10 give 0, not 180). Weather code
    takes the most severe member, matching how the period summaries pick the worst code.
    """
    n = len(h["time"])
    out = {"time": h["time"]}
    for v in HOURLY:
        cols = [h[k] for k in h if k == v or k.startswith(v + "_member")]
        if not cols:
            continue
        vals = []
        for i in range(n):
            xs = [c[i] for c in cols if c[i] is not None]
            if not xs:
                vals.append(None)
            elif v == "wind_direction_10m":
                sx = sum(math.sin(math.radians(x)) for x in xs)
                cx = sum(math.cos(math.radians(x)) for x in xs)
                vals.append(math.degrees(math.atan2(sx, cx)) % 360)
            elif v == "weather_code":
                vals.append(max(xs))
            else:
                vals.append(sum(xs) / len(xs))
        out[v] = vals
    return out


def request_model(resort: dict, cfg: dict, model: str) -> dict:
    """Return the model object for one resort and one model.

    `model` is an Open-Meteo model id, or "ens:<id>" for that model's ensemble (members averaged).
    """
    s = cfg["settings"]
    els = [resort["elevations"][lvl] for lvl in LEVELS]
    ensemble = model.startswith(ENSEMBLE_PREFIX)
    api_model = model[len(ENSEMBLE_PREFIX):] if ensemble else model
    params = {
        "latitude": ",".join([str(resort["lat"])] * len(LEVELS)),
        "longitude": ",".join([str(resort["lon"])] * len(LEVELS)),
        "elevation": ",".join(str(e) for e in els),
        "hourly": ",".join(HOURLY),
        "timezone": s["timezone"],
        "forecast_days": s["forecast_days"],
        "past_days": PAST_DAYS,
        "models": api_model,
        "wind_speed_unit": "kmh",
    }
    # Ensemble calls are the ones rate limited (HTTP 429). One try only, so a limit
    # costs one request instead of minutes of backoff; the run keeps the other models.
    payload = http_get(ENSEMBLE_URL if ensemble else FORECAST_URL, params=params, tag=resort["id"],
                       retries=1 if ensemble else 3)
    if isinstance(payload, dict):  # Open-Meteo reports errors as a JSON object
        raise RuntimeError(f"{model}: {payload.get('reason', payload)}")
    if len(payload) != len(LEVELS):
        raise RuntimeError(f"{model}: expected {len(LEVELS)} locations, got {len(payload)}")
    if ensemble:
        payload = [{"hourly": ensemble_mean(loc["hourly"])} for loc in payload]

    # Variables that the model does not provide come back as all-null. Drop them and record it.
    unsupported = []
    for v in HOURLY:
        vals = [x for loc in payload for x in loc["hourly"].get(v, [])]
        if not vals or all(x is None for x in vals):
            unsupported.append(v)

    now_hour = local_now(cfg).replace(minute=0, second=0, microsecond=0, tzinfo=None)
    model_obj = {"model": model, "model_run_utc": None, "unsupported": unsupported, "levels": {}}
    horizon = None  # last hour the model forecasts (short-range models stop early)
    for lvl, loc in zip(LEVELS, payload):
        h = loc["hourly"]
        by_hour = {}
        for i, t in enumerate(h["time"]):
            rec = {v: (h[v][i] if v in h and v not in unsupported else None) for v in HOURLY}
            by_hour[datetime.fromisoformat(t)] = rec
        lvl_horizon = max((datetime.fromisoformat(t) for t, x in zip(h["time"], h["temperature_2m"])
                           if x is not None), default=None)
        horizon = lvl_horizon if horizon is None else min(horizon, lvl_horizon or horizon)
        model_obj["levels"][lvl] = {
            "elevation_m": resort["elevations"][lvl],
            "days": build_days(by_hour, s["forecast_days"], now_hour),
            "totals": build_totals(by_hour, now_hour, lvl_horizon),
        }
    model_obj["horizon_local"] = horizon.isoformat(timespec="minutes") if horizon else None
    return model_obj


def hours_between(by_hour: dict, start: datetime, end: datetime):
    t = start
    while t < end:
        rec = by_hour.get(t)
        if rec is not None:
            yield rec
        t += timedelta(hours=1)


def summarise(recs) -> dict:
    recs = list(recs)

    def vals(k):
        return [r[k] for r in recs if r.get(k) is not None]

    def total(k):
        v = vals(k)
        return sum(v) if v else None

    def mean(k):
        v = vals(k)
        return sum(v) / len(v) if v else None

    def biggest(k):
        v = vals(k)
        return max(v) if v else None

    def smallest(k):
        v = vals(k)
        return min(v) if v else None

    return {
        "snow": total("snowfall"),
        "rain": total("rain"),
        "tmax": biggest("temperature_2m"),
        "tmin": smallest("temperature_2m"),
        "fmax": biggest("apparent_temperature"),
        "fmin": smallest("apparent_temperature"),
        "hum": mean("relative_humidity_2m"),
        "wind": mean("wind_speed_10m"),
        "gust": biggest("wind_gusts_10m"),
        "dir": prevailing_direction(vals("wind_direction_10m")),
        "frz": mean("freezing_level_height"),
        "code": biggest("weather_code"),
    }


def prevailing_direction(degrees: list[float]):
    """Most common 45-degree sector, returned as the sector centre in degrees."""
    if not degrees:
        return None
    counts = [0] * 8
    for d in degrees:
        counts[int(((d % 360) + 22.5) // 45) % 8] += 1
    best = max(range(8), key=lambda i: counts[i])  # first sector wins ties
    return best * 45


def build_days(by_hour: dict, forecast_days: int, now_hour: datetime) -> list[dict]:
    """Yesterday plus the forecast days. Periods: AM 06-11, PM 12-17, night 18-05 (starts that day)."""
    first = (now_hour - timedelta(days=1)).date()
    days = []
    for i in range(forecast_days + 1):
        d = first + timedelta(days=i)
        start = datetime.combine(d, time(0))
        cal = summarise(hours_between(by_hour, start, start + timedelta(days=1)))
        days.append({
            "date": d.isoformat(),
            "calendar": {"snow": cal["snow"], "rain": cal["rain"]},
            "am": summarise(hours_between(by_hour, datetime.combine(d, time(6)), datetime.combine(d, time(12)))),
            "pm": summarise(hours_between(by_hour, datetime.combine(d, time(12)), datetime.combine(d, time(18)))),
            "night": summarise(hours_between(by_hour, datetime.combine(d, time(18)),
                                             datetime.combine(d + timedelta(days=1), time(6)))),
        })
    return days


def build_totals(by_hour: dict, now_hour: datetime, horizon: datetime | None) -> dict:
    """Snow (cm) from the current hour onward. A window the model does not cover is null, not zero."""
    out = {}
    for label, hours in (("snow_24h", 24), ("snow_48h", 48), ("snow_7d", 24 * 7), ("snow_16d", 24 * 16)):
        end = now_hour + timedelta(hours=hours)
        if horizon is None or end > horizon + timedelta(hours=1):
            out[label] = None
            continue
        recs = list(hours_between(by_hour, now_hour, end))
        out[label] = summarise(recs)["snow"] if recs else None
    return out


def run(cfg: dict, status: Status, only: str | None) -> int:
    s = cfg["settings"]
    primary = s["models"]["primary"]
    compare = s["models"]["compare"]
    for resort in select_resorts(cfg, only):
        rid = resort["id"]
        issued = utc_now()
        models = {}
        status.clear(rid, "forecast:")  # drop last run's per-model errors so only this run's show
        for model in [primary, *compare]:
            try:
                models[model] = request_model(resort, cfg, model)
                log.info("%s %s ok", rid, model)
            except Exception as exc:  # fail soft: keep the other models
                status.fail(rid, f"forecast:{model}", str(exc))
        if not models:
            status.fail(rid, "forecast", "no model succeeded; previous files kept")
            continue
        payload = {
            "resort": rid,
            "name": resort["name"],
            "issued_utc": utc_iso(issued),
            "timezone": s["timezone"],
            "forecast_days": s["forecast_days"],
            "primary": primary,
            "compare": compare,
            "elevations_m": resort["elevations"],
            "models": models,
        }
        rdir = DATA_DIR / rid
        write_json(rdir / "latest.json", payload)
        write_json(rdir / "archive" / f"{snapshot_stamp(issued)}.json", payload)
        # Our own record: the first run of each local day from DAILY_HOUR on, kept indefinitely.
        today = local_now(cfg).date()
        day_file = rdir / "history" / f"{today.isoformat()}.json"
        if local_now(cfg).hour >= DAILY_HOUR and not day_file.exists():
            write_json(day_file, payload)
        status.ok(rid, "forecast", f"{len(models)} of {1 + len(compare)} models")
        log.info("%s wrote latest.json and snapshot (%d models)", rid, len(models))
    return 0


def main() -> int:
    setup_logging()
    args = parse_args("Fetch Open-Meteo forecasts for enabled resorts.")
    cfg = load_config()
    status = Status("fetch_forecast", cfg)
    try:
        return run(cfg, status, args.resort)
    finally:
        status.save()


if __name__ == "__main__":
    raise SystemExit(main())
