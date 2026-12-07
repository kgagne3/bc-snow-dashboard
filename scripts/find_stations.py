"""List the nearest ECCC climate stations (with recent daily snow) and BC ASWS stations for a resort.

Use the output to fill in eccc_climate_id and check asws_max_km in config/resorts.yaml.
Works for any resort id in the config, enabled or not.

Usage: python scripts/find_stations.py --resort sunpeaks
"""
from __future__ import annotations

from datetime import timedelta

from common import (haversine_km, http_get, load_config, local_today, parse_args, select_resorts,
                    setup_logging, log)

ECCC_STATIONS = "https://api.weather.gc.ca/collections/climate-stations/items"
ECCC_ITEMS = "https://api.weather.gc.ca/collections/climate-daily/items"
ASWS_WFS = "https://openmaps.gov.bc.ca/geo/pub/WHSE_WATER_MANAGEMENT.SSL_SNOW_ASWS_STNS_SP/ows"
ASWS_DIR = "https://www.env.gov.bc.ca/wsd/data_searches/snow/asws/data/"
ECCC_LIMIT = 12   # candidates checked for recent snow data (one request each)
ASWS_LIMIT = 8
CHECK_DAYS = 60


def eccc_candidates(resort: dict, cfg: dict, rid: str, max_km: float) -> None:
    lat, lon = resort["lat"], resort["lon"]
    pad = max_km / 111.0  # roughly 111 km per degree of latitude
    bbox = f"{lon - pad:.3f},{lat - pad:.3f},{lon + pad:.3f},{lat + pad:.3f}"
    payload = http_get(ECCC_STATIONS, params={"bbox": bbox, "f": "json", "limit": 300}, tag=rid)
    rows = []
    for f in payload.get("features", []):
        p = f["properties"]
        clon, clat = f["geometry"]["coordinates"][:2]
        km = haversine_km(lat, lon, clat, clon)
        if km > max_km:
            continue
        last = (p.get("DLY_LAST_DATE") or "")[:10]
        if not last:
            continue  # no daily record at all
        rows.append((km, p))
    rows.sort(key=lambda r: r[0])

    today = local_today(cfg)
    start = today - timedelta(days=CHECK_DAYS)
    print(f"\nECCC climate stations within {max_km:.0f} km (checked for daily snow in the last {CHECK_DAYS} days)")
    print(f"{'id':>9}  {'name':<32} {'elev m':>7} {'km':>6}  {'last daily':<11} {'snow days':>9}")
    for km, p in rows[:ECCC_LIMIT]:
        sid = p["CLIMATE_IDENTIFIER"]
        params = {"CLIMATE_IDENTIFIER": sid, "f": "json", "limit": 500,
                  "datetime": f"{start.isoformat()}T00:00:00Z/{today.isoformat()}T23:59:59Z"}
        try:
            days = http_get(ECCC_ITEMS, params=params, tag=rid).get("features", [])
            snow_days = sum(1 for f in days if f["properties"].get("TOTAL_SNOW") is not None)
        except Exception as exc:  # keep listing even if one station fails
            log.warning("%s: %s", sid, exc)
            snow_days = "error"
        elev = p.get("ELEVATION") or "?"
        last = (p.get("DLY_LAST_DATE") or "")[:10]
        print(f"{sid:>9}  {str(p.get('STATION_NAME'))[:32]:<32} {str(elev)[:7]:>7} {km:>6.1f}  {last:<11} {snow_days!s:>9}")
    print("A good choice has snow days close to the number of days with data. Put its id in eccc_climate_id.")


def asws_candidates(resort: dict, rid: str) -> None:
    payload = http_get(ASWS_WFS, params={
        "service": "WFS", "version": "2.0.0", "request": "GetFeature",
        "typeName": "WHSE_WATER_MANAGEMENT.SSL_SNOW_ASWS_STNS_SP", "outputFormat": "application/json",
    }, tag=rid)
    lat, lon = resort["lat"], resort["lon"]
    max_km = resort.get("asws_max_km", 60)
    rows = []
    for f in payload.get("features", []):
        p = f["properties"]
        if p.get("LATITUDE") is None:
            continue
        km = haversine_km(lat, lon, p["LATITUDE"], p["LONGITUDE"])
        if km <= max_km:
            rows.append((km, p))
    rows.sort(key=lambda r: r[0])

    headers = {}
    for fname in ("SD.csv", "SW.csv"):
        text = http_get(ASWS_DIR + fname, tag=rid, expect="text")
        headers[fname] = [h.strip().split(" ")[0] for h in text.splitlines()[0].split(",")]

    print(f"\nBC ASWS stations within {max_km} km (nearest first; 'live' = has a depth or SWE column in the current CSVs)")
    print(f"{'id':>7}  {'name':<30} {'elev m':>7} {'km':>6}  {'status':<9} live")
    for km, p in rows[:ASWS_LIMIT]:
        loc = p["LOCATION_ID"]
        live = any(loc in headers[name] for name in headers)
        print(f"{loc:>7}  {str(p.get('LOCATION_NAME'))[:30]:<30} {str(p.get('ELEVATION') or '?'):>7} {km:>6.1f}  "
              f"{str(p.get('STATUS')):<9} {'yes' if live else 'no'}")
    print("Pick a station near the resort's mid elevation that is live. The fetch script ranks them the same way.")


def main() -> int:
    setup_logging()
    args = parse_args("List nearby ECCC and BC ASWS stations for a resort.")
    cfg = load_config()
    if not args.resort:
        raise SystemExit("pass --resort <id>")
    for resort in select_resorts(cfg, args.resort):
        rid = resort["id"]
        print(f"== {resort['name']} ({rid}) at {resort['lat']}, {resort['lon']}; "
              f"mid elevation {resort['elevations']['mid']} m; config eccc_climate_id: {resort.get('eccc_climate_id')}")
        max_km = resort.get("asws_max_km", 60)
        eccc_candidates(resort, cfg, rid, max_km)
        asws_candidates(resort, rid)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
