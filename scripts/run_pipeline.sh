#!/usr/bin/env bash
# Run the whole data pipeline once, then commit docs/data if anything changed.
#
# Runs on jarvis from systemd (bc-snow.timer, every 3 hours local time). The steps
# match .github/workflows/update.yml. Each script exits 0 on partial failure and
# records problems in docs/data/status.json, so this script only fails when a
# script crashes; systemd then marks bc-snow.service as failed.
#
# Environment:
#   SNOW_PYTHON   python to run (default: python3)
#   SNOW_PUSH     set to 1 to pull --rebase and push after committing (needs git credentials)
#   SNOW_CONTACT_EMAIL  optional, added to the User-Agent (see scripts/common.py)
set -euo pipefail

cd "$(dirname "$0")/.."
PY="${SNOW_PYTHON:-python3}"

"$PY" scripts/fetch_forecast.py
"$PY" scripts/fetch_previous_runs.py
"$PY" scripts/fetch_actuals.py
"$PY" scripts/build_index.py

git add docs/data
if git diff --cached --quiet; then
  echo "No data changes"
  exit 0
fi

git commit -q -m "data: update $(date -u +'%Y-%m-%d %H:%M UTC')"
echo "Committed data changes"

if [ "${SNOW_PUSH:-0}" = "1" ]; then
  git pull -q --rebase --autostash
  git push -q
  echo "Pushed"
fi
