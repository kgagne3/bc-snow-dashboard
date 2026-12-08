# BC Snow Dashboard

A free, static snow forecast dashboard for BC ski resorts, modelled on the Snow-Forecast.com resort view. Five resorts are enabled: Whistler Blackcomb, Big White, Whitewater, Sun Peaks and Revelstoke.

- **Forecast** (`docs/index.html`): 16-day snow and rain bars at top, mid and base elevations, a totals strip, and an AM / PM / night table with temperature, feels like, humidity, wind and freezing level.
- **History and verification** (`docs/history.html`): how the forecast for any day changed across the last 7 days of runs, forecast against measured snow at lead 1, 2, 3, 5 and 7 days, and bias by source.

No backend and no front-end build. A GitHub Actions cron job runs Python scripts that write JSON into `docs/data/` and commit it. GitHub Pages serves `docs/`.

## Layout

```
config/resorts.yaml              resorts, elevations, stations, models, settings
scripts/common.py                HTTP with retries, time zones, JSON writing, status.json
scripts/fetch_forecast.py        Open-Meteo forecast: 3 elevations, 16 days, all models
scripts/fetch_previous_runs.py   Open-Meteo Previous Runs: lead days 1-7, last 14 days (daily)
scripts/fetch_actuals.py         ECCC climate-daily, BC ASWS, resort report (daily)
scripts/build_index.py           index.json, archive pruning, verification.json
scripts/find_stations.py         list nearby ECCC and ASWS stations for a resort
docs/index.html, app.js, style.css           forecast page
docs/history.html, history.js                history and verification page
docs/data/                       generated JSON, committed by the workflow
.github/workflows/update.yml     schedule, run, commit
```

Python 3.12 with `requests` and `pyyaml` only (pinned in `requirements.txt`).

## Run it locally

```bash
pip install -r requirements.txt
python scripts/fetch_forecast.py                 # every enabled resort
python scripts/fetch_forecast.py --resort whistler
python scripts/fetch_previous_runs.py --force    # once-a-day jobs; --force ignores the daily gate
python scripts/fetch_actuals.py --force
python scripts/build_index.py
python -m http.server 8000 --directory docs      # then open http://localhost:8000
```

Every script exits 0 on partial failure. Problems go into `docs/data/status.json`, which the pages show.

## Add a resort

1. `python scripts/find_stations.py --resort <id>` lists the nearest ECCC stations (with recent daily snow) and BC ASWS stations (with distance and elevation).
2. Fill in `eccc_climate_id` (or leave it `null` if no station has daily snow), check `elevations`, and optionally set `resort_report.url`.
3. Set `enabled: true`, run the scripts, then commit. No code changes are needed.

## Set up GitHub Pages

1. Push this repo to GitHub.
2. **Settings > Pages > Build and deployment > Deploy from a branch > `main` / `/docs`.**
3. Optional: **Settings > Secrets and variables > Actions > Variables**, add `SNOW_CONTACT_EMAIL`. It goes into the User-Agent that the scripts send. Without it, the User-Agent has no contact address. The workflow already sets `contents: write`, so no repo-level permission change is needed.
4. Run the workflow once from the Actions tab (`workflow_dispatch`) to check it.

The cron runs at minute 17 every 3 hours (UTC). The once-a-day jobs run on the first run at or after 07:00 Pacific, and `status.json` records that they are done so they do not repeat.

## API budget

Per resort per day (see `status.json` > `api_calls`):

| Source | Calls per day |
|---|---|
| Forecast: 1 call per model (4 models: primary + 3 compare) × 8 runs | 32 |
| Ensemble mean: 1 call (`ens:gem_global`) × 8 runs | 8 |
| ECCC climate-daily and station (once a day) | 2 |
| BC ASWS station list and CSVs (once a day) | 4 |
| Resort report (at most once a day) | 1 |

That is about 47 per resort per day. `CALL_BUDGET_PER_RESORT` in `scripts/common.py` is 120 and is a log figure only, not a hard limit. Adding a model costs 8 calls a day.

Previous Runs is no longer fetched. The pipeline keeps its own record instead: `docs/data/<resort>/history/<YYYY-MM-DD>.json`, the first forecast run of each local day from 07:00, kept indefinitely. Verification uses it for days older than the 7-day archive. `scripts/fetch_previous_runs.py` remains in the repo but is not run.

Ensembles are listed as `ens:<model>` in `config/resorts.yaml` (for example `ens:gfs_seamless`). Each one averages the control run and all its members at every hour, through the Open-Meteo ensemble API. Wind direction is averaged as a unit vector, and weather code takes the most severe member. Open-Meteo's non-commercial limit is 10,000 a day.

## Data files

- `docs/data/index.json`: enabled resorts, primary and compare models, archive snapshot list.
- `docs/data/<resort>/latest.json`: all models, all elevations. Each elevation has 17 days (yesterday plus 16 forecast days), each with `am`, `pm`, `night` and `calendar` (the calendar day) summaries, plus snow totals for 24 h, 48 h, 7 days and 16 days.
- `docs/data/<resort>/archive/<YYYY-MM-DDTHHMMZ>.json`: a snapshot of each run, pruned after `archive_days` (7).
- `docs/data/<resort>/previous_runs.json`: Previous Runs, merged by date and kept all season.
- `docs/data/<resort>/actuals.json`: ECCC, ASWS and resort records keyed by local date, each with source, station id, station elevation and distance. `null` means missing, never 0.
- Extra BC ASWS stations listed as `asws_extra` in the config are kept as their own sources, `asws:<id>` (for Whistler: Tenquille Lake 1D06P and Tetrahedron 3A28P). They are not picked automatically, and they are not limited by `asws_max_km`. Tetrahedron is about 70 km from the resort.
- `docs/data/<resort>/resort_report_history.json`: the resort's own report, one entry a day (the page shows only the current values).
- `docs/data/<resort>/verification.json`: forecast vs actuals per date, plus bias.
- `docs/data/status.json`: per-source health, the last 50 errors, API call counts, and the daily-job stamps.

## Decisions I made where the spec was open

- **Calendar day for totals.** Each archive day also stores `calendar` snow and rain (00:00 to 23:59). ECCC and Previous Runs use the same calendar day, so verification compares like with like. The AM / PM / night periods follow the spec.
- **Feels like.** The spec says the period max and min. The table shows the period low ("Feels low"), which matters most for skiing. The max is stored as `fmax`.
- **Wind direction** is the most common 45° sector across the period, shown as an arrow.
- **Weather icon** is the worst (highest) WMO code in the period.
- **Freezing level** is the period mean, and it is blank where the model does not provide it.
- **Lead days.** Lead L for day D is the archive run issued on D-L (if it still exists), otherwise Previous Runs `lead L` for D.
- **ASWS daily values.** New snow is the positive day-to-day change in the end-of-day depth. SWE gain is the positive day-to-day change in end-of-day SWE. A value drops to null if the instrument reset.
- **Resort report 24 h value** reported at about 07:00 on day D is stored against day D-1.
- **Resort report level.** The resort's own numbers are compared with the forecast at `resort_report.level` (default mid). I could not tell from the page which elevation the resort reports, so this is a guess to check against the resort.
- **Station elevations.** Each source's station elevation and distance are shown under the verification table, so you can judge which forecast elevation it matches. The error table lets you pick the forecast elevation and the measured source.
- **Daily gate.** Once-a-day jobs run from 07:00 Pacific, and retry on the next run if they fail (except the resort report, which is marked as attempted so it makes only one request a day).

## Where the live API differed from the spec

These were found during the build, against the live APIs, on 2026-12-07.

1. **Forecast elevations.** The Open-Meteo forecast API rejects one lat/lon with three elevations ("elevation must have the same number of elements as coordinates"). The script repeats lat/lon once per elevation in one call, which gives the three-element response the spec describes.
2. **Model run time.** The forecast endpoint does not return a model run time. `model_run_utc` is `null`, and the page says so. The `issued_utc` field is when this job fetched the forecast.
3. **Unsupported variables are all-null, not missing.** `freezing_level_height` comes back as an all-null array from `gem_seamless` and `ecmwf_ifs025`. Only `gfs_seamless` provides it. The script detects all-null variables, leaves them out, and lists them in each model's `unsupported`. The page shows "–" for freezing level on those models.
4. **ECMWF is not elevation-aware here.** `ecmwf_ifs025` gives identical snow totals at top and mid (for example 111 cm over 7 days). This is a property of the model's grid, not a bug, but it means its elevation spread is not informative.
5. **Whistler village ECCC station has no daily snow.** Station 1048898 (WHISTLER, 658 m) returns `TOTAL_SNOW` as null for every day, including the 2025–26 season. The config uses **WHISTLER ROUNDHOUSE (1108906, 1835 m)**, about 0.6 km from the resort point, which reports daily snow. It sits between the mid (1480 m) and top (2284 m) elevations, not at the village, so it is labelled with its real elevation. Read its numbers with that in mind.
6. **ECCC stations per resort (checked 2026-12-08).**
   - Sun Peaks uses **SUN PEAKS MOUNTAIN (1168204, 1,847 m, 2.8 km)**, which reports daily snow.
   - Whitewater uses **NELSON RIXEN CREEK (114EMDM, 760 m, 19 km)**, the only nearby station with daily snow. It is about 1,000 m below the resort's mid elevation, so read it as a valley reference.
   - Big White and Revelstoke have **no** ECCC station with daily snow nearby (Big White's 1,841 m station last reported in 1999; Revelstoke Airport reports daily with no snow values). Their ECCC source is `null`. ASWS covers them instead: McCulloch (2F03AP, 15 km, 1245 m) for Big White, and Mount Revelstoke (2A06P, 9.1 km, 1850 m) for Revelstoke.
   - Sun Peaks' ASWS is Turtle (1F07P, 20 km, 660 m), which is low for the resort. Deadman River (1C32P, 56 km, 1460 m) is the higher alternative.
7. **The resort report is blocked for this client.** The Whistler report page returned a short "The system cannot process your request" error page to this script's User-Agent, instead of the report. The parser works on a saved copy of the full page: the snow fields are embedded JSON (`{"Inches": "0", "Centimeters": "2"}`), so it does not need to parse HTML markup. The script logs the failure, writes nothing for that day, and does not retry until the next day. I did not try other User-Agent strings to get past the block. If the resort is fine with this client, set `SNOW_CONTACT_EMAIL` and check again, or ask the resort for a data feed.
8. **ASWS units are assumed.** The hourly CSVs have no unit header. Depth is treated as cm and SWE as mm (the usual ASWS units). Check this against a station's published units before relying on the bias numbers.
9. **Previous Runs does take `elevation`.** The spec asked to check this, and it returns one array per elevation.
10. **Models stop at different times.** Open-Meteo returns nulls, not zeros, past a model's range. At Whistler (2026-12-07): HRRR ends about 2 days out, HRDPS about 2 days, UKMO and Météo-France about 5 and 4 days, ICON about 7 days, GEM about 10 days, ECMWF about 14 days, GFS and NBM about 15 and 10 days. Totals past a model's last hour are now null, not a short sum. Before this, GEM's "16-day" total was really a 10-day total. `horizon_local` in each model records where it stops.

## Not done yet

- The resort report has not produced data for any resort (see item 7).
- Big White, Whitewater, Sun Peaks and Revelstoke were added on 2026-12-08 and run through the full pipeline. Their ASWS stations were picked by distance, so Big White's is 1,245 m.

## Attribution

Weather data by [Open-Meteo.com](https://open-meteo.com/) (CC BY 4.0). Contains information licensed under the [Open Government Licence - Canada](https://open.canada.ca/en/open-government-licence-canada) (ECCC). Contains information licensed under the [Open Government Licence - British Columbia](https://www2.gov.bc.ca/gov/content/data/policy-standards/open-data/open-government-licence-bc) (BC ASWS).
