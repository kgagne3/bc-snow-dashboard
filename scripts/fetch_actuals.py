"""Fetch the three verification sources, keep them separate, and write docs/data/<resort>/actuals.json.

  a. ECCC climate-daily (official, village/station level). Last 14 days, every day (data lags).
  b. BC Automated Snow Weather Stations (measured, high elevation). Whole season from the
     hourly CSVs. Daily new snow = positive day-to-day change in snow depth. Daily SWE gain =
     positive day-to-day change in SWE. Depth change understates new snow (settling), so
     SWE gain is the more reliable of the two.
  c. Resort-reported snow (what the resort publishes). Fetched once a day, after DAILY_HOUR.
     Parsed from the page's embedded JSON. History is kept in resort_report_history.json.

Every record carries its source, station id, station elevation and distance. Missing values are
null, never 0. A failure in one source does not stop the others: exit code is always 0.

Usage: python scripts/fetch_actuals.py [--resort ID] [--force]
"""
from __future__ import annotations

import json
import re
from datetime import date, datetime, timedelta, timezone

from common import (DATA_DIR, Status, haversine_km, http_get, load_config, local_now, log,
                    parse_args, read_json, select_resorts, setup_logging, tzinfo, utc_iso, write_json)

ECCC_ITEMS = "https://api.weather.gc.ca/collections/climate-daily/items"
ECCC_STATIONS = "https://api.weather.gc.ca/collections/climate-stations/items"
ECCC_DAYS_BACK = 14
ASWS_WFS = "https://openmaps.gov.bc.ca/geo/pub/WHSE_WATER_MANAGEMENT.SSL_SNOW_ASWS_STNS_SP/ows"
ASWS_DIR = "https://www.env.gov.bc.ca/wsd/data_searches/snow/asws/data/"
ASWS_FILES = {"depth": "SD.csv", "swe": "SW.csv", "precip": "PC.csv"}
ASWS_CANDIDATES = 3


# ---------------------------------------------------------------- a. ECCC

def fetch_eccc(resort: dict, cfg: dict, status: Status) -> dict[str, dict] | None:
    rid = resort["id"]
    sid = resort.get("eccc_climate_id")
    if not sid:
        status.note(rid, "eccc", "no ECCC station configured (run scripts/find_stations.py)")
        return None
    meta = http_get(ECCC_STATIONS, params={"CLIMATE_IDENTIFIER": sid, "f": "json"}, tag=rid)
    feat = (meta.get("features") or [None])[0]
    if not feat:
        raise RuntimeError(f"ECCC station {sid} not found")
    lon, lat = feat["geometry"]["coordinates"][:2]
    elev = float(feat["properties"]["ELEVATION"]) if feat["properties"].get("ELEVATION") else None
    station = {
        "source": "ECCC climate-daily",
        "station_id": sid,
        "station_name": feat["properties"].get("STATION_NAME"),
        "station_elev_m": elev,
        "distance_km": haversine_km(resort["lat"], resort["lon"], lat, lon),
    }

    today = local_now(cfg).date()
    start = today - timedelta(days=ECCC_DAYS_BACK)
    params = {
        "CLIMATE_IDENTIFIER": sid,
        "f": "json",
        "datetime": f"{start.isoformat()}T00:00:00Z/{today.isoformat()}T23:59:59Z",
        "limit": 500,
    }
    payload = http_get(ECCC_ITEMS, params=params, tag=rid)
    out = {}
    for f in payload.get("features", []):
        p = f["properties"]
        day = (p.get("LOCAL_DATE") or "")[:10]
        if not day:
            continue
        out[day] = dict(station, snow_cm=p.get("TOTAL_SNOW"), snow_on_ground_cm=p.get("SNOW_ON_GROUND"),
                        precip_mm=p.get("TOTAL_PRECIPITATION"))
    return out


# ---------------------------------------------------------------- b. ASWS

def pick_asws_stations(resort: dict, cfg: dict, tag: str) -> list[dict]:
    """Stations within asws_max_km, ranked by distance plus elevation gap to the resort's mid."""
    wfs = http_get(ASWS_WFS, params={
        "service": "WFS", "version": "2.0.0", "request": "GetFeature",
        "typeName": "WHSE_WATER_MANAGEMENT.SSL_SNOW_ASWS_STNS_SP", "outputFormat": "application/json",
    }, tag=tag)
    mid = resort["elevations"]["mid"]
    max_km = resort.get("asws_max_km", 60)
    cands = []
    for f in wfs.get("features", []):
        p = f["properties"]
        if p.get("LATITUDE") is None or p.get("LONGITUDE") is None:
            continue
        km = haversine_km(resort["lat"], resort["lon"], p["LATITUDE"], p["LONGITUDE"])
        if km > max_km:
            continue
        elev = p.get("ELEVATION")
        gap = abs(elev - mid) if elev is not None else 1000.0
        cands.append((km + gap / 250.0, km, p))
    cands.sort(key=lambda c: c[0])
    return [dict(p, _km=km) for _, km, p in cands[:ASWS_CANDIDATES]]


def column_for(header: list[str], location_id: str) -> int | None:
    for i, h in enumerate(header):
        if h.strip().split(" ")[0] == location_id:
            return i
    return None


def daily_end_values(text: str, col: int, tz) -> dict[date, float]:
    """Last non-empty value per local day, from an hourly UTC CSV."""
    out: dict[date, tuple[datetime, float]] = {}
    lines = text.splitlines()
    for line in lines[1:]:
        parts = line.split(",")
        if len(parts) <= col or not parts[col].strip():
            continue
        try:
            t = datetime.strptime(parts[0].strip(), "%Y-%m-%d %H:%M").replace(tzinfo=timezone.utc)
            v = float(parts[col])
        except ValueError:
            continue
        local_day = t.astimezone(tz).date()
        if local_day not in out or t > out[local_day][0]:
            out[local_day] = (t, v)
    return {d: v for d, (_, v) in out.items()}


def positive_change(end: dict[date, float]) -> dict[date, float | None]:
    """Day D: max(0, end[D] - end[D-1]). None if either day is missing or the value reset."""
    out = {}
    for d, v in end.items():
        prev = end.get(d - timedelta(days=1))
        out[d] = None if prev is None else max(0.0, v - prev)
    return out


def station_series(st: dict, texts: dict[str, str], tz, km: float) -> dict[str, dict] | None:
    """Daily ASWS values for one station, keyed by local date. None if it has no data now."""
    loc = st["LOCATION_ID"]
    cols = {}
    for k, text in texts.items():
        header = text.splitlines()[0].split(",")
        cols[k] = column_for(header, loc)
    if cols["depth"] is None and cols["swe"] is None:
        return None
    depth = daily_end_values(texts["depth"], cols["depth"], tz) if cols["depth"] is not None else {}
    swe = daily_end_values(texts["swe"], cols["swe"], tz) if cols["swe"] is not None else {}
    precip = daily_end_values(texts["precip"], cols["precip"], tz) if cols["precip"] is not None else {}
    if not depth and not swe:
        return None
    new_depth = positive_change(depth)
    swe_gain = positive_change(swe)
    precip_day = positive_change(precip)
    meta = {
        "source": "BC ASWS",
        "station_id": loc,
        "station_name": st.get("LOCATION_NAME"),
        "station_elev_m": st.get("ELEVATION"),
        "distance_km": km,
    }
    out = {}
    for d in sorted(set(depth) | set(swe)):
        out[d.isoformat()] = dict(meta,
                                  new_snow_depth_cm=new_depth.get(d),
                                  snow_depth_cm=depth.get(d),
                                  swe_gain_mm=swe_gain.get(d),
                                  swe_mm=swe.get(d),
                                  precip_mm=precip_day.get(d))
    return out


def fetch_asws(resort: dict, cfg: dict, status: Status) -> dict[str, dict] | None:
    rid = resort["id"]
    stations = pick_asws_stations(resort, cfg, rid)
    if not stations:
        status.note(rid, "asws", f"no BC ASWS station within {resort.get('asws_max_km', 60)} km")
        return None
    texts = {k: http_get(ASWS_DIR + fn, tag=rid, expect="text") for k, fn in ASWS_FILES.items()}
    tz = tzinfo(cfg)
    for st in stations:
        out = station_series(st, texts, tz, st["_km"])
        if out is None:
            continue  # this station has no data right now; try the next candidate
        status.ok(rid, "asws", f"{st['LOCATION_ID']} {st.get('LOCATION_NAME')} ({st['_km']:.1f} km)")
        return out
    status.note(rid, "asws", f"none of {len(stations)} nearby stations had data")
    return None


def fetch_asws_extra(resort: dict, cfg: dict, status: Status) -> dict[str, dict]:
    """Extra stations listed as asws_extra in the config. Each becomes its own source, asws:<id>.

    They are not ranked or chosen automatically: the config names them, and each is kept
    separate so its error can be compared on its own.
    """
    rid = resort["id"]
    ids = [str(x) for x in resort.get("asws_extra") or []]
    if not ids:
        return {}
    wfs = http_get(ASWS_WFS, params={
        "service": "WFS", "version": "2.0.0", "request": "GetFeature",
        "typeName": "WHSE_WATER_MANAGEMENT.SSL_SNOW_ASWS_STNS_SP", "outputFormat": "application/json",
    }, tag=rid)
    by_id = {f["properties"]["LOCATION_ID"]: f["properties"] for f in wfs.get("features", [])}
    texts = {k: http_get(ASWS_DIR + fn, tag=rid, expect="text") for k, fn in ASWS_FILES.items()}
    tz = tzinfo(cfg)
    out = {}
    for loc in ids:
        st = by_id.get(loc)
        if st is None:
            status.note(rid, f"asws:{loc}", "station id not in the BC ASWS list")
            continue
        km = haversine_km(resort["lat"], resort["lon"], st["LATITUDE"], st["LONGITUDE"])
        series = station_series(dict(st, LOCATION_ID=loc), texts, tz, km)
        if series is None:
            status.note(rid, f"asws:{loc}", f"{st.get('LOCATION_NAME')} has no data right now")
            continue
        status.ok(rid, f"asws:{loc}", f"{loc} {st.get('LOCATION_NAME')} ({km:.1f} km)")
        out[f"asws:{loc}"] = series
    return out


# ---------------------------------------------------------------- c. resort report

REPORT_FIELDS = {
    "TwentyFourHourSnowfall": "snow_24h_cm",
    "OvernightSnowfall": "overnight_cm",
    "FortyEightHourSnowfall": "snow_48h_cm",
    "SevenDaySnowfall": "snow_7d_cm",
    "BaseDepth": "base_depth_cm",
}


def parse_resort_report(html: str) -> dict[str, float | None]:
    """Pull the snow report from the page's embedded JSON (values like {"Inches":"0","Centimeters":"2"})."""
    found: dict[str, float | None] = {}
    for key, out_key in REPORT_FIELDS.items():
        m = re.search(r'"%s"\s*:\s*(\{[^{}]*\})' % re.escape(key), html)
        if not m:
            continue
        obj = json.loads(m.group(1))
        raw = obj.get("Centimeters")
        found[out_key] = float(raw) if raw not in (None, "") else None
    if not found:
        if len(html) < 5000 or "cannot process your request" in html:
            raise RuntimeError("resort site returned an error page instead of the report "
                               "(it may be refusing this client); nothing written for today")
        raise RuntimeError("no snow fields found in resort page; page structure may have changed")
    return found


def fetch_resort_report(resort: dict, cfg: dict, status: Status, actuals_records: dict,
                        local_day: date) -> None:
    rid = resort["id"]
    rr = resort.get("resort_report") or {}
    if not rr.get("enabled") or not rr.get("url"):
        status.note(rid, "resort_report", "disabled in config")
        return
    html = http_get(rr["url"], tag=rid, expect="text", retries=2, timeout=45)
    fields = parse_resort_report(html)
    entry = {"date": local_day.isoformat(), "fetched_utc": utc_iso(), "url": rr["url"], **fields}

    path = DATA_DIR / rid / "resort_report_history.json"
    history = read_json(path, []) or []
    history = [h for h in history if h.get("date") != entry["date"]] + [entry]
    history.sort(key=lambda h: h["date"])
    write_json(path, history)

    # The 24 h value reported at ~07:00 on day D covers mostly day D-1.
    prev_day = (local_day - timedelta(days=1)).isoformat()
    actuals_records.setdefault(prev_day, {})["resort"] = {
        "source": "resort report",
        "station_id": rid,
        "station_name": resort["name"],
        "station_elev_m": resort["elevations"][rr.get("level", "mid")],
        "distance_km": 0.0,
        "level": rr.get("level", "mid"),
        "snow_cm": fields.get("snow_24h_cm"),
        "window": "24 h to about 07:00 local on the next day",
    }
    status.ok(rid, "resort_report", f"24 h {fields.get('snow_24h_cm')} cm")


# ---------------------------------------------------------------- run

def run(cfg: dict, status: Status, only: str | None, force: bool) -> int:
    today = local_now(cfg).date()
    for resort in select_resorts(cfg, only):
        rid = resort["id"]
        records: dict[str, dict] = {}
        path = DATA_DIR / rid / "actuals.json"
        existing = read_json(path, {}) or {}
        records = existing.get("records", {})

        actuals_due = status.daily_due(f"{rid}:actuals", force)
        any_ok = False
        if actuals_due:
            for name, fn in (("eccc", fetch_eccc), ("asws", fetch_asws)):
                try:
                    res = fn(resort, cfg, status)
                except Exception as exc:
                    status.fail(rid, name, str(exc))
                    continue
                if res is None:
                    continue
                any_ok = True
                for day, rec in res.items():
                    records.setdefault(day, {})[name] = rec
            try:
                for name, series in fetch_asws_extra(resort, cfg, status).items():
                    any_ok = True
                    for day, rec in series.items():
                        records.setdefault(day, {})[name] = rec
            except Exception as exc:
                status.fail(rid, "asws_extra", str(exc))
            if any_ok:
                status.mark_daily(f"{rid}:actuals")
        else:
            log.info("%s actuals: already done today (or before %02d:00 local)", rid, 7)

        if status.daily_due(f"{rid}:resort_report", force):
            # One request a day. Mark it attempted even if parsing fails, so it is not retried.
            status.mark_daily(f"{rid}:resort_report")
            try:
                fetch_resort_report(resort, cfg, status, records, today)
            except Exception as exc:
                status.fail(rid, "resort_report", str(exc))

        write_json(path, {
            "resort": rid,
            "updated_utc": utc_iso(),
            "timezone": cfg["settings"]["timezone"],
            "note": "Keyed by local date. Null means missing. Sources are kept separate.",
            "records": records,
        })
        log.info("%s actuals written (%d days)", rid, len(records))
    return 0


def main() -> int:
    setup_logging()
    args = parse_args("Fetch ECCC, BC ASWS and resort-reported snow (daily).")
    cfg = load_config()
    status = Status("fetch_actuals", cfg)
    try:
        return run(cfg, status, args.resort, args.force)
    finally:
        status.save()


if __name__ == "__main__":
    raise SystemExit(main())
