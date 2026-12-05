#!/usr/bin/env bash
# Production-like check: build the images, start an isolated stack on port 8531
# with a copy of the serving snapshot, and verify health, headers, sizes and caching.
# The live stack (project grid-load-forecast, port 8530, its images and volume)
# is not touched: the check stack has its own project name, port and image tags.
# PROD_CHECK_SELECT_ONLY=1 only selects the snapshot, prints its path and exits.
set -euo pipefail

PROJECT=grid-load-forecast-check
BASE=http://127.0.0.1:8531
COMPOSE=(docker compose -p "$PROJECT" -f compose.yaml -f compose.check.yaml)
fail() { echo "FAIL: $*" >&2; exit 1; }

# The snapshot comes from GRIDLOAD_DATA_DIR if it is set. Otherwise it is copied out of
# the running API container of the live stack; the pipeline publishes it with an atomic
# rename, so the copy is always a complete snapshot. Without a live stack it is
# data/serving.duckdb, which must be at most 7 days old: the browser checks expect a
# current context week.
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
select_data_dir() {
    if [[ -n ${GRIDLOAD_DATA_DIR:-} ]]; then
        DATA_DIR=$GRIDLOAD_DATA_DIR
        [[ -f "$DATA_DIR/serving.duckdb" ]] || fail "$DATA_DIR/serving.duckdb missing: run the pipeline first"
        echo "snapshot: $DATA_DIR/serving.duckdb (GRIDLOAD_DATA_DIR)"
    elif [[ -n $(docker compose -p grid-load-forecast ps --status running -q api 2>/dev/null) ]]; then
        DATA_DIR=$tmp
        docker compose -p grid-load-forecast cp api:/data/serving.duckdb "$DATA_DIR/serving.duckdb" >/dev/null 2>&1 \
            || fail "copying serving.duckdb from the live API container failed"
        echo "snapshot: copied from the live API container"
    else
        DATA_DIR=data
        [[ -f "$DATA_DIR/serving.duckdb" ]] \
            || fail "no live stack running and $DATA_DIR/serving.duckdb missing: start the stack or set GRIDLOAD_DATA_DIR"
        [[ -n $(find "$DATA_DIR/serving.duckdb" -mtime -7) ]] \
            || fail "$DATA_DIR/serving.duckdb is older than 7 days: start the live stack, refresh the local data or set GRIDLOAD_DATA_DIR"
        echo "snapshot: $DATA_DIR/serving.duckdb (no live stack running)"
    fi
}
select_data_dir
[[ ${PROD_CHECK_SELECT_ONLY:-} == 1 ]] && { ls -l "$DATA_DIR/serving.duckdb"; exit 0; }

# Remove a previous check stack first (it is left running for the load test).
"${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
listeners=$(ss -Hltn 'sport = :8531') || fail "ss failed"
[[ -z "$listeners" ]] || fail "port 8531 is in use"
"${COMPOSE[@]}" build --quiet
"${COMPOSE[@]}" create --quiet-pull >/dev/null
# Copy the snapshot into the isolated volume before the API starts.
docker run --rm -v "${PROJECT}_gridload-data:/data" -v "$(realpath "$DATA_DIR"):/src:ro" \
    --user 0 grid-load-forecast-python:check \
    sh -c 'cp -p /src/serving.duckdb /data/ && chown -R 10001 /data'
"${COMPOSE[@]}" up -d

# Known vulnerabilities in the built images: critical findings with a fix block the
# release, high findings are listed for the record.
# Scanner image pin, updated by hand (Dependabot does not read this script).
TRIVY=aquasec/trivy:0.68.1@sha256:a93fd67162843c0f749002af9245fe9a2e5edc41445bd71d3949c803e95ef05b
for image in grid-load-forecast-python:check grid-load-forecast-web:check; do
    docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v grid-load-forecast-trivy-cache:/root/.cache \
        "$TRIVY" image --quiet --severity HIGH --ignore-unfixed --exit-code 0 "$image"
    docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v grid-load-forecast-trivy-cache:/root/.cache \
        "$TRIVY" image --quiet --severity CRITICAL --ignore-unfixed --exit-code 1 "$image" \
        || fail "Trivy failed or found critical vulnerabilities with a fix in $image"
done

for _ in $(seq 1 60); do
    state=$("${COMPOSE[@]}" ps --format '{{.Service}}={{.Health}}' | sort | tr '\n' ' ')
    [[ "$state" == "api=healthy pipeline=healthy web=healthy " ]] && break
    sleep 2
done
[[ "$state" == "api=healthy pipeline=healthy web=healthy " ]] || fail "services not healthy: $state"
echo "health: $state"

# The API must see the client address that Caddy saw, not Caddy's own address and not
# a value the client put into X-Forwarded-For; the per-client limit counts by it.
web_ip=$(docker inspect -f "{{(index .NetworkSettings.Networks \"${PROJECT}_backend\").IPAddress}}" "${PROJECT}-web-1")
curl -sf -o /dev/null -H 'X-Forwarded-For: 203.0.113.9' "$BASE/api/v1/series?client-address-check" \
    || fail "client address request failed"
seen=$("${COMPOSE[@]}" logs --no-log-prefix api | { grep -F 'client-address-check' || true; } | tail -1 | awk '{print $2}')
[[ -n "$seen" && "$seen" != "$web_ip":* && "$seen" != 203.0.113.9:* ]] \
    || fail "API sees client address '$seen' (web is $web_ip)"
echo "client address seen by the API: $seen"

headers=$(curl -sfI "$BASE/")
for header in "Content-Security-Policy: default-src 'self'" "X-Content-Type-Options: nosniff" \
              "Referrer-Policy: no-referrer" "X-Frame-Options: DENY" "Cache-Control: no-cache"; do
    grep -qiF "$header" <<<"$headers" || fail "missing header on /: $header"
done
grep -qi '^server:' <<<"$headers" && fail "Server header is exposed"
grep -qi '^content-security-policy:' <<<"$(curl -s -D - -o /dev/null "$BASE/api/v1/health")" \
    || fail "CSP missing on API responses"

asset=$(curl -sf "$BASE/" | grep -o '/assets/[^"]*\.js' | head -1) || true
[[ -n "$asset" ]] || fail "no hashed script in index.html"
curl -sfI "$BASE$asset" | grep -qi 'cache-control: public, max-age=31536000, immutable' \
    || fail "hashed asset not cacheable"
missing=$(curl -s -D - -o /dev/null "$BASE/assets/missing.js")
grep -q '^HTTP/[0-9.]* 404' <<<"$missing" || fail "missing asset does not return 404"
for response in "$missing" "$(curl -s -D - -o /dev/null -X TRACE "$BASE/")"; do
    grep -qi '^content-security-policy:' <<<"$response" || fail "CSP missing on an error response"
    grep -qi '^server:' <<<"$response" && fail "Server header is exposed on an error response"
done
encoding=$(curl -s -D - -o /dev/null -H 'Accept-Encoding: gzip' "$BASE$asset")
grep -qi '^content-encoding: gzip' <<<"$encoding" || fail "static assets are not compressed"
gzip_size=$(curl -s -H 'Accept-Encoding: gzip' "$BASE$asset" | wc -c)
echo "main script over the wire (gzip): $((gzip_size / 1024)) kB"

status=$(curl -sf "$BASE/api/v1/status")
python3 -c 'import json,sys; s=json.load(sys.stdin); assert s["initialised"], s; print("snapshot:", s["snapshot_created_at"])' <<<"$status"
for path in /api/v1/forecasts /api/v1/backtest/metrics /api/v1/series; do
    code=$(curl -s -o /dev/null -w '%{http_code} %{size_download}' "$BASE$path")
    echo "$path -> $code bytes"
    [[ $code == 200* ]] || fail "$path returned $code"
done
[[ $(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/actuals?series=load&start=2025-01-01&end=2026-01-02") == 422 ]] \
    || fail "range limit not enforced"

# Abusive clients run in containers on the stack's default network, so that each one
# has an address of its own, as different clients on the internet would.
abuse() {
    local name=$1; shift
    docker run --rm --name "$PROJECT-abuse-$name" --network "${PROJECT}_default" --read-only --cap-drop ALL \
        --ulimit nofile=65536:65536 -v "$(realpath scripts):/t:ro" --entrypoint python \
        grid-load-forecast-python:check -I /t/loadtest_abuse.py "$@"
}
W=http://web:8080/api/v1

# One address with 400 connections: another address must still get 200 from /health
# and /status on every probe.
abuse flood flood 12 400 "$W/forecasts/days" >/dev/null &
flood_pid=$!
sleep 1.5
probe=$(abuse probe probe 9 250 "$W/health" "$W/status")
wait "$flood_pid" || fail "flood client failed"
python3 -c '
import json, sys
results = json.load(sys.stdin)["results"]
for name in ("health", "status"):
    codes, p95 = results[name]["codes"], results[name]["p95"]
    assert set(codes) == {"200"}, (name, codes)
    print(f"{name} under 400 connections from one address: {codes}, p95 {p95} ms")
' <<<"$probe" || fail "health or status refused under 400 connections: $probe"

# Half-open connections from one address: more than Caddy may open at once and more
# than got a 128 MB web container killed. The container must survive and answer again.
flood=$(abuse halfopen halfopen 9000 20)
state=$(docker inspect -f '{{.State.Status}} {{.State.OOMKilled}}' "$PROJECT-web-1")
[[ $state == "running false" ]] || fail "web container did not survive the connection flood: $state"
code=000
for _ in $(seq 1 20); do
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$BASE/api/v1/health") || true
    [[ $code == 200 ]] && break
    sleep 1
done
[[ $code == 200 ]] || fail "web does not answer after the connection flood"
peak=$(docker exec "$PROJECT-web-1" cat /sys/fs/cgroup/memory.peak)
echo "web survived the connection flood (memory peak $((peak / 1048576)) MiB): $flood"
"${COMPOSE[@]}" ps --format '{{.Name}} {{.Status}}'
echo "prod-check: server checks passed"

# Browser checks with real data: light and dark, 1440 and 390 px, axe, console, CSP.
SCREENSHOT_DIR=${SCREENSHOT_DIR:-$(pwd)/web/test-results-live} LIVE_BASE_URL=$BASE \
    npx --no-install --prefix web playwright test --config web/playwright.live.config.ts
echo "prod-check: browser checks passed"
