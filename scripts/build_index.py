"""Build docs/data/index.json and docs/data/<resort>/verification.json.

index.json: enabled resorts, last update time, and the archive snapshot list per resort.
  Snapshots older than settings.archive_days are pruned here.

verification.json, per resort:
  For each completed past date D, the forecast snow for leads 1, 2, 3, 5 and 7 days
  (archive snapshot issued on D-L when it exists, otherwise Previous Runs), at the top,
  mid and base elevations, next to each actuals source. Errors are forecast minus actual.
  Bias is the mean error per level, source and lead, over the last 7 days and the season.

Usage: python scripts/build_index.py [--resort ID]
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

from common import (DATA_DIR, Status, load_config, local_today, log, parse_args, read_json,
                    select_resorts, setup_logging, tzinfo, utc_iso, utc_now, write_json)

LEADS = [1, 2, 3, 5, 7]
LEVELS = ["top", "mid", "base"]
# Which actuals field each source is compared with.
SOURCE_FIELDS = {"resort": "snow_cm", "asws": "new_snow_depth_cm", "eccc": "snow_cm"}


def source_fields(records: dict) -> dict[str, str]:
    """The fixed sources plus one per extra ASWS station (asws:<id>) found in the actuals."""
    fields = dict(SOURCE_FIELDS)
    for rec in records.values():
        for name in rec:
            if name.startswith("asws:") and name not in fields:
                fields[name] = "new_snow_depth_cm"
    return fields


# ---------------------------------------------------------------- archive helpers

def snapshot_issued(name: str) -> datetime | None:
    """Parse 2026-12-07T1517Z.json into an aware UTC datetime."""
    try:
        return datetime.strptime(name.removesuffix(".json"), "%Y-%m-%dT%H%MZ").replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def prune_archive(rdir: Path, archive_days: int) -> int:
    """Delete snapshots older than archive_days. Returns how many were removed."""
    cutoff = utc_now() - timedelta(days=archive_days)
    removed = 0
    archive = rdir / "archive"
    if not archive.is_dir():
        return 0
    for f in archive.glob("*.json"):
        issued = snapshot_issued(f.name)
        if issued is not None and issued < cutoff:
            f.unlink()
            removed += 1
    return removed


def list_snapshots(rdir: Path) -> list[str]:
    archive = rdir / "archive"
    if not archive.is_dir():
        return []
    return sorted(f.name for f in archive.glob("*.json") if snapshot_issued(f.name) is not None)


def archive_by_issue_date(rdir: Path, cfg: dict) -> dict:
    """{local issue date: snapshot payload}, keeping the last run of each day."""
    tz = tzinfo(cfg)
    out = {}
    for name in list_snapshots(rdir):  # sorted by time, so the last one per day wins
        payload = read_json(rdir / "archive" / name)
        if not payload:
            continue
        issued = datetime.fromisoformat(payload["issued_utc"].replace("Z", "+00:00")).astimezone(tz)
        out[issued.date()] = payload
    # Our own daily record fills in days whose archive snapshots were pruned.
    for path in sorted((rdir / "history").glob("*.json")):
        payload = read_json(path)
        if payload:
            out.setdefault(datetime.fromisoformat(path.stem).date(), payload)
    return out


# ---------------------------------------------------------------- verification

def forecast_for(date_iso: str, lead: int, D, archive: dict, previous: dict) -> tuple[dict | None, str | None]:
    """Forecast snow for day D at each level, from lead days before. Returns (values, source)."""
    issue_day = D - timedelta(days=lead)
    snap = archive.get(issue_day)
    if snap is not None:
        model = snap["models"].get(snap["primary"])
        if model:
            vals = {}
            for lvl in LEVELS:
                days = {d["date"]: d for d in model["levels"][lvl]["days"]}
                day = days.get(date_iso)
                vals[lvl] = day["calendar"]["snow"] if day else None
            if any(v is not None for v in vals.values()):
                return vals, "archive"
    vals = {}
    for lvl in LEVELS:
        cell = (previous.get("elevations", {}).get(lvl, {}).get(date_iso) or {}).get(str(lead))
        vals[lvl] = cell["s"] if cell else None
    if any(v is not None for v in vals.values()):
        return vals, "previous_runs"
    return None, None


def build_verification(resort: dict, cfg: dict) -> dict | None:
    rid = resort["id"]
    rdir = DATA_DIR / rid
    previous = read_json(rdir / "previous_runs.json", {}) or {}
    actuals = read_json(rdir / "actuals.json", {}) or {}
    records = actuals.get("records", {})
    if not previous and not records:
        return None

    archive = archive_by_issue_date(rdir, cfg)
    today = local_today(cfg)
    dates = set(previous.get("elevations", {}).get("top", {}).keys()) | set(records.keys())
    dates = sorted(d for d in dates if datetime.fromisoformat(d).date() < today)

    fields = source_fields(records)
    rows = []
    for date_iso in dates:
        D = datetime.fromisoformat(date_iso).date()
        forecast = {}
        for lead in LEADS:
            vals, src = forecast_for(date_iso, lead, D, archive, previous)
            if vals is not None:
                forecast[str(lead)] = {**vals, "src": src}
        rec = records.get(date_iso, {})
        actual = {}
        for name, field in fields.items():
            cell = rec.get(name) or {}
            actual[name] = cell.get(field)
        if not forecast and all(v is None for v in actual.values()):
            continue
        rows.append({"date": date_iso, "forecast": forecast, "actual": actual})

    # Bias: mean of (forecast - actual) per level, source and lead.
    latest_date = datetime.fromisoformat(dates[-1]).date() if dates else today
    window_start = latest_date - timedelta(days=6)
    bias = {}
    for lvl in LEVELS:
        bias[lvl] = {}
        for source in fields:
            bias[lvl][source] = {}
            for lead in LEADS:
                season, recent = [], []
                for row in rows:
                    f = row["forecast"].get(str(lead))
                    a = row["actual"].get(source)
                    if not f or f.get(lvl) is None or a is None:
                        continue
                    err = f[lvl] - a
                    season.append(err)
                    if datetime.fromisoformat(row["date"]).date() >= window_start:
                        recent.append(err)
                bias[lvl][source][str(lead)] = {
                    "season": round(sum(season) / len(season), 1) if season else None,
                    "season_n": len(season),
                    "last7": round(sum(recent) / len(recent), 1) if recent else None,
                    "last7_n": len(recent),
                }

    sources = {
        "resort": {"label": "Resort-reported 24 h snow", "level": (resort.get("resort_report") or {}).get("level", "mid"),
                   "note": "Resort's own measurement or report. Only the current day's report exists, so history is built by this job."},
        "asws": {"label": "BC ASWS new snow (depth change)", "note": "Depth change understates new snow because the snowpack settles. SWE gain is in the actuals file."},
        "eccc": {"label": "ECCC station snow (climate-daily)", "note": "Village/station level. Data can lag by a day or more."},
    }
    for name in fields:
        if name.startswith("asws:"):
            sources[name] = {"label": f"BC ASWS {name[5:]} (depth change)", "note": "Extra BC ASWS station listed in the config. Depth change understates new snow."}
        if name in ("asws", "eccc") or name.startswith("asws:"):
            if name not in sources:
                sources[name] = {"label": name}
            for rec in records.values():
                if rec.get(name):
                    sources[name].update({"station_id": rec[name].get("station_id"),
                                          "station_name": rec[name].get("station_name"),
                                          "station_elev_m": rec[name].get("station_elev_m"),
                                          "distance_km": rec[name].get("distance_km")})
                    break

    return {
        "resort": rid,
        "updated_utc": utc_iso(),
        "leads": LEADS,
        "levels": LEVELS,
        "elevations_m": resort["elevations"],
        "units": "cm",
        "sources": sources,
        "rows": rows,
        "bias": bias,
    }


# ---------------------------------------------------------------- index

def build_index_entry(resort: dict, cfg: dict, status: Status) -> dict | None:
    rid = resort["id"]
    rdir = DATA_DIR / rid
    latest = read_json(rdir / "latest.json")
    if latest is None:
        status.fail(rid, "index", "no latest.json yet; resort left out of index")
        return None
    pruned = prune_archive(rdir, cfg["settings"]["archive_days"])
    if pruned:
        log.info("%s pruned %d archive snapshots", rid, pruned)
    return {
        "id": rid,
        "name": resort["name"],
        "lat": resort["lat"],
        "lon": resort["lon"],
        "elevations_m": resort["elevations"],
        "primary": latest["primary"],
        "compare": latest["compare"],
        "issued_utc": latest["issued_utc"],
        "latest": f"{rid}/latest.json",
        "archive": [f"{rid}/archive/{name}" for name in list_snapshots(rdir)],
        "archive_days": cfg["settings"]["archive_days"],
        "verification": f"{rid}/verification.json",
    }


def main() -> int:
    setup_logging()
    args = parse_args("Build docs/data/index.json and verification tables.")
    cfg = load_config()
    status = Status("build_index", cfg)
    try:
        built = []
        for resort in select_resorts(cfg, args.resort):
            entry = build_index_entry(resort, cfg, status)
            if not entry:
                continue
            built.append(entry)
            try:
                ver = build_verification(resort, cfg)
                if ver is not None:
                    write_json(DATA_DIR / resort["id"] / "verification.json", ver)
                    status.ok(resort["id"], "verification", f"{len(ver['rows'])} days")
            except Exception as exc:  # fail soft: the index still builds
                status.fail(resort["id"], "verification", str(exc))

        if args.resort:
            # A single-resort run keeps the other entries that are already in the index.
            prev = read_json(DATA_DIR / "index.json", {}) or {}
            kept = [r for r in prev.get("resorts", []) if r["id"] != args.resort]
            order = [r["id"] for r in cfg["resorts"]]
            built = sorted(kept + built, key=lambda r: order.index(r["id"]))
        write_json(DATA_DIR / "index.json", {
            "updated_utc": utc_iso(),
            "timezone": cfg["settings"]["timezone"],
            "forecast_days": cfg["settings"]["forecast_days"],
            "resorts": built,
        })
        status.ok("_all", "index", f"{len(built)} resorts")
        return 0
    finally:
        status.save()


if __name__ == "__main__":
    raise SystemExit(main())
