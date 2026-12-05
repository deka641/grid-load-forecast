# Operate the pipeline

## Check the state

```bash
docker compose ps                              # health of all services
docker compose exec pipeline gridload status   # runs, coverage per series, errors and warnings of the last run
curl -s http://127.0.0.1:8530/api/v1/status    # what the dashboard sees
```

A run with status `partial` loaded fresh data, but an older chunk or a follow-up step (forecast, backtest) failed, or SMARD withdrew stored values from a recent week of a series other than the grid load (errors on chunks that ended more than seven days ago also count as `partial`). A `partial` run always has at least one error. A run stored before schema version 3 can be `partial` without any logged error: a failed follow-up step was not logged then, and a recent source gap made the run `partial`. A gap that SMARD left in a week that ended within the last seven days is a warning instead: nothing in the pipeline can fill it, so it does not change the status, and a run with only warnings is `ok`. A forecast skipped because no load value of the 24 hours before the cutoff is available is a warning of the run too (see below). Errors and warnings of the last run are listed apart in `gridload status` (`errors_last_run`, `warnings_last_run`), counted with the first five messages in `last_load_run` of `/api/v1/status`, named in the footer of the dashboard, and written to the pipeline log. An error that belongs to no series, such as `step failed: forecast`, has `series` null. `failed` means recent data could not be loaded, or recent grid load values were withdrawn, which the forecast depends on. A `partial` run counts as a success for the pipeline healthcheck (see below for its other conditions), so a withdrawal that persists in a series other than the grid load shows up in the status, not as an unhealthy container.

The pipeline container (`gridload healthcheck`, every 60 seconds, unhealthy after three failed checks) is healthy while a run reports progress at least every 15 minutes. Between runs it is healthy when all three hold: the last run with status `ok` or `partial` ended less than 26 hours ago, the newest load value is less than 12 hours old, and the newest forecast covers the day due. The day due is the rule of the dashboard note on a missing forecast (see below): the current Berlin day, and from 21:00 Berlin time the next day. So a forecast step that fails or is skipped every day turns the container unhealthy at 21:00 of the first evening without the forecast for the next day, although every run is `ok` or `partial`, and it stays unhealthy through midnight until a run issues a forecast again. The newest forecast is the newest LightGBM run, the same day as `last_forecast.delivery_day` of `/api/v1/status`, also when the baseline was served in its place. Each run records it in the heartbeat file once its snapshot is published. Consequences:

- After the pipeline was stopped for days, the container is unhealthy as soon as its start-up run has finished, until a run after 12:00 issues the forecast for the next day; started after 12:00, the start-up run usually issues it itself. During each run it counts as healthy, so `docker compose ps` can show `healthy` for a few minutes per hour while the forecast is still missing.
- A new volume has no forecast yet. Until a run has issued one, the forecast condition holds before 21:00 and fails from 21:00 to midnight. The full backfill (about 75 minutes) issues the forecast for the next day itself when it ends after 12:00, so a stack started on an empty volume is unhealthy only if that forecast could not be issued. A volume whose history is too short to train on (28 days) never gets a forecast and is unhealthy every evening.
- The heartbeat of an earlier version has no forecast day; the first run after the update records it.

Unhealthy is a signal only. `restart: unless-stopped` restarts a container when it exits, not when its healthcheck fails, and the API and the web container wait only for the pipeline container to start, not to be healthy, so an unhealthy pipeline restarts nothing and the dashboard keeps serving the newest snapshot.

## Keep the pipeline running before a delivery day

A delivery day is forecast only by runs between 12:00 and 24:00 (Europe/Berlin) on the day before. From midnight on, the runs consider only the following day, so a day that has no forecast by then gets none, and none is issued later: a forecast for a day that has already begun would no longer be a day-ahead forecast. If the pipeline is stopped during that window, or none of its runs in it finds a load value in the 24 hours before 10:00, the day is missing from `/api/v1/forecasts/days` and from the day selector of the dashboard. A run that skips the forecast for that reason records a warning (`forecast for 2026-12-02 skipped: no load value in the 24 hours before the cutoff`, series null), which leaves its status `ok`; a stopped pipeline records nothing. Once the newest forecast is older than the day due (the current day; from 21:00 Berlin time the next day, because from 20:00 the runs issue a late forecast and the hour leaves room for the run at 20:05), the dashboard says so below the headline, names the days without a forecast and says when the next one is expected if the pipeline runs (before 12:00: between 12:00 and 21:00 today; from 12:00: by 21:00 today; from 21:00: the forecast for the day after tomorrow, between 12:00 and 21:00 tomorrow); it reads the current time from the status response, not from the browser clock. Plan maintenance for the morning. After an outage in the afternoon or evening, start the stack before midnight: the pipeline container runs the job once at start-up and then at minute 5 of every hour, so the last scheduled run that can still issue the forecast starts at 23:05.

## Pick up corrections to older data

The hourly run reloads the four newest weeks. To check older weeks for corrections:

```bash
docker compose exec pipeline gridload ingest --refetch-weeks 52
```

Unchanged chunks are recognised by their hash and skipped, changed values overwrite the stored ones and increase their revision.

## Accept values that SMARD removed

The pipeline keeps stored values that a new response no longer contains, unless only a short tail at the end of the current week is missing (at most 8 quarter hours, all newer than the newest value still published). It reports the chunk as an error with one of two messages:

- "N stored values are now missing in an open chunk (more than 8, not at its end or no value left); kept the stored values, wrote M new values" for the current week. New values are still stored, and the chunk is fetched again by every run.
- "N stored values are now missing in a completed chunk; kept the stored values" for a week that has ended.

For the grid load this fails the run while the week is open and for seven days after it ended, because the forecast depends on it; after that the run is `partial`, and the error stays in the status for as long as the hourly run still reloads that week (the newest four). If SMARD keeps serving the response without those values, every hourly run is `failed` for that whole time: `gridload status` lists the message under `errors_last_run`, `/api/v1/status` shows the last load run as `failed`, and once no run has succeeded for 26 hours the pipeline container turns unhealthy. Forecasts and snapshots continue meanwhile, computed from the stored values. For other series the run is `partial` and the container stays healthy.

First check on SMARD.de whether the values were removed on purpose. If they were not, wait: the next run fetches the week again and takes the values once SMARD serves them. If they were, accept the withdrawal for that series only, with N large enough to reach the reported week (the default of 4 covers the current week and the three before it):

```bash
docker compose exec pipeline gridload ingest --series KEY --refetch-weeks N --accept-withdrawals
```

This deletes the withdrawn values locally, stores the chunk, publishes a new snapshot and records the run as `ok` (`partial` if other chunks of the series still report errors; both count as a success for the healthcheck), so the container is healthy again after its next check. It accepts every withdrawal in the reloaded weeks of that series, so keep N as small as the report allows. Later scheduled runs no longer report the chunk, and if SMARD publishes the values again they are stored as usual. Like every writing command it fails with a lock error while the hourly run is active; run it again afterwards.

## Switch wholesale prices off

Set `GRIDLOAD_INCLUDE_PRICES=false` (in the shell or in `.env`) and recreate the services:

```bash
GRIDLOAD_INCLUDE_PRICES=false docker compose up -d
```

After the services are recreated, the API no longer offers prices and the dashboard hides the price chart; the next pipeline run publishes a snapshot without any price data.

## Run the backtest on demand

```bash
docker compose exec pipeline gridload backtest --days 365
```

The command needs the warehouse exclusively; if the hourly run is active, wait until it has finished.

A run stored before schema version 2 has no error distribution. The pipeline treats such a run as due and recomputes the backtest with its first run after the update (at most one attempt a day, like the weekly refresh); until then the dashboard says that the spread follows with the next backtest. This command fills the distribution at once.

## Back up the data

```bash
make backup
```

The command copies every file of the data volume (`grid-load-forecast_gridload-data`) into `data/backups/<UTC timestamp>/` and prints the path and the size of each file; on 5 December 2026 that was 576 MiB, 554 MiB of it `warehouse.duckdb`. It stops the pipeline service for the copy, so that no run writes the warehouse meanwhile, and starts it again afterwards, also when the copy fails; the API and the dashboard keep serving. If the heartbeat reports a run in progress, the command refuses and changes nothing: try again once `gridload status` shows the run finished. A command started by hand with `docker compose exec pipeline` writes no heartbeat if it is `gridload backtest`, and stopping the service ends it, so wait for such a command to finish first. The restarted pipeline begins with a run of its own, as after every start. A failed backup leaves no directory behind, so every directory in `data/backups/` is complete. The backups stay on the same disk as the volume; copy them elsewhere to survive the loss of that disk.

## Restore a backup

A backup restores into the same version of the stack or a newer one. On start the pipeline applies the migrations the backup lacks, always forward; an older version would run on a schema it does not know (`schema_version` in `/api/v1/status` shows the version in use). The restore replaces every file in the volume, including any `.wal` file of the current warehouse, so run `make backup` first if the current state may still be needed.

```bash
docker compose stop
docker run --rm --network none --user 0 \
    -v grid-load-forecast_gridload-data:/data \
    -v "$PWD/data/backups/<timestamp>:/backup:ro" \
    grid-load-forecast-python:local \
    sh -c 'find /data -mindepth 1 -delete && cp -a /backup/. /data/ && chown -R 10001:10001 /data && find /data -type d -exec chmod 755 {} + && find /data -type f -exec chmod 644 {} +'
docker compose start
docker compose ps                              # api and web healthy; the pipeline too once it covers the day due
curl -s http://127.0.0.1:8530/api/v1/status    # snapshot_created_at and last_forecast of the backup
```

The API serves the restored snapshot at once. The pipeline starts with a run that loads everything SMARD published since the backup was taken. Forecasts for delivery days that passed in between are not issued later (see [Keep the pipeline running before a delivery day](#keep-the-pipeline-running-before-a-delivery-day)).

## Undo schema version 3

Schema version 3 allows `load_log.series_key` to be NULL, for errors of a run that belong to no series (a failed follow-up step, a source that stopped answering). It adds no column, so the code before it keeps working on a migrated warehouse: it reads the schema version as current and writes the same rows as before. To return a warehouse to version 2, stop the stack, keep a copy of `warehouse.duckdb`, and run:

```sql
DELETE FROM load_log WHERE series_key IS NULL;
ALTER TABLE load_log ALTER COLUMN series_key SET NOT NULL;
DELETE FROM schema_version WHERE version = 3;
```

This removes only the log rows of run errors without a series. The next start of the current code applies the migration again.

## Undo schema version 2

Undo schema version 3 first. Schema version 2 adds the table `backtest_errors` and changes no existing table, so the code before it keeps working on a migrated warehouse. To return a warehouse to version 1, stop the stack, keep a copy of `warehouse.duckdb`, and run these statements on it (for example with the DuckDB command line, or `duckdb.connect("warehouse.duckdb")` in Python):

```sql
DROP TABLE backtest_errors;
DELETE FROM schema_version WHERE version = 2;
```

The next start of the current code applies the migration again with an empty table.

## Copy the data out of the container

```bash
docker compose cp pipeline:/data/serving.duckdb ./serving-copy.duckdb
```

## Publish through a Cloudflare tunnel

cloudflared runs on the host and forwards the public hostname to the dashboard. Point the tunnel at `http://127.0.0.1:8530`, not `http://localhost:8530`: the port is published on IPv4 only, and `localhost` may resolve to `::1`.

Every request through the tunnel reaches Caddy from the same host address. Caddy therefore takes the client address from the `CF-Connecting-IP` header, which Cloudflare sets to the visitor's address and overwrites when a visitor sends one, and passes it to the API as the only entry of `X-Forwarded-For`. The per-client limits of the API (16 requests in flight, 2 query slots, half the byte budget) apply to each visitor, not to all visitors together. Caddy accepts the header only from private addresses, that is from the host and from the containers of the stack; requests without it, such as local ones on port 8530, count by their own address as before.

With the `restart: "no"` of `compose.override.example.yaml`, the containers do not come back after a reboot of the host: the site is down until `docker compose up -d` starts the stack again. Rebuilding or recreating the `web` service interrupts the site for a few seconds.

The tunnel does not limit the request rate. Add a rate limiting rule for the hostname in the Cloudflare dashboard (Security, Security rules, Rate limiting rules) with the expression `(http.host eq "<hostname>")`, counted per IP, for example 100 requests in 10 seconds with a block of 10 seconds. The free plan allows one such rule per zone. Until such a rule exists, only the per-client limits of the API apply. The live hostname gridload.dekaport.dev has exactly this rule.
