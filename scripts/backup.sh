#!/usr/bin/env bash
# Back up the data volume of the live stack (project grid-load-forecast) into
# data/backups/<UTC timestamp>/. The pipeline service is stopped for the copy, so the
# warehouse is not written meanwhile, and started again afterwards, also when the
# backup fails. The API and the web container keep serving. The script refuses to
# start while the heartbeat reports a run in progress. A command started by hand with
# docker compose exec (gridload backtest writes no heartbeat) is stopped with the service.
set -euo pipefail
cd "$(dirname "$0")/.."

PROJECT=grid-load-forecast
VOLUME=${PROJECT}_gridload-data
IMAGE=${BACKUP_IMAGE:-grid-load-forecast-python:local}
BACKUP_ROOT=${BACKUP_DIR:-data/backups}
COMPOSE=(docker compose -p "$PROJECT")
fail() { echo "FAIL: $*" >&2; exit 1; }

docker volume inspect "$VOLUME" >/dev/null 2>&1 || fail "volume $VOLUME not found"

running=$("${COMPOSE[@]}" ps --status running -q pipeline) || fail "docker compose ps failed"
was_running=false
if [[ -n $running ]]; then
    was_running=true
    # A run writes a running heartbeat as it makes progress; the healthcheck
    # treats one younger than 15 minutes as a run in progress, and so does this guard.
    # A running heartbeat older than that is left over from a run that was stopped.
    if ! "${COMPOSE[@]}" exec -T pipeline python -I -c '
import json, sys
from datetime import UTC, datetime, timedelta
try:
    beat = json.load(open("/data/heartbeat.json", encoding="utf-8"))
except FileNotFoundError:
    sys.exit(0)
age = datetime.now(UTC) - datetime.fromisoformat(beat["updated_at"])
if beat["state"] == "running" and age <= timedelta(minutes=15):
    print(f"a pipeline run is in progress (heartbeat {beat["updated_at"]})", file=sys.stderr)
    sys.exit(1)
'; then
        fail "try again once the run has finished (docker compose exec pipeline gridload status)"
    fi
fi

stamp=$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p "$BACKUP_ROOT"
dest=$(realpath "$BACKUP_ROOT")/$stamp
mkdir "$dest"

restart() {
    local code=$?
    trap - EXIT
    # An incomplete backup is removed, so that every directory left is a complete one.
    [[ $code == 0 ]] || rm -rf -- "$dest"
    if [[ $was_running == true ]]; then
        echo "starting the pipeline service again"
        "${COMPOSE[@]}" start pipeline >/dev/null || { echo "FAIL: could not start the pipeline service" >&2; code=1; }
    fi
    exit "$code"
}
trap restart EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ $was_running == true ]]; then
    echo "stopping the pipeline service"
    "${COMPOSE[@]}" stop pipeline >/dev/null
fi

# The volume is mounted read-only; the copy is written as the calling user, so the
# files in the backup belong to them.
docker run --rm --pull=never --network none --user "$(id -u):$(id -g)" \
    -v "$VOLUME:/data:ro" -v "$dest:/backup" "$IMAGE" \
    cp -a /data/. /backup/ || fail "copy into $dest failed"
[[ -f $dest/warehouse.duckdb ]] || fail "no warehouse.duckdb in the backup"

echo "backup: $dest"
(cd "$dest" && find . -type f -printf '%s\t%P\n' | sort -k2 | numfmt --to=iec --field=1 --suffix=B)
echo "total: $(du -sh "$dest" | cut -f1)"
