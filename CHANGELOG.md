# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

The project uses [Semantic Versioning](https://semver.org/) in its 0.x form: a minor version marks a new project phase, and patch releases may add features and tighten input validation.

## [Unreleased]

### Changed

- The live hostname gridload.dekaport.dev has a Cloudflare rate limiting rule: more than 100 requests in 10 seconds from one IP address are blocked for 10 seconds. SECURITY.md and the operations guide say so and name the current place of the setting in the Cloudflare dashboard.

## [0.1.6] - 2026-12-05

### Added

- `GET /api/v1/forecasts` carries `day_type`: the day type of the delivery day in the calendar of the model and the backtest (`workday`, `saturday`, or `sunday_holiday` for Sundays and nationwide public holidays), the values of the backtest scope `day_type`. It is nullable; a client should read `null` or a missing field as unknown.
- On a day that has ended, the dashboard shows the actual peak and its hour under the forecast peak, or says that it is not known yet while an hour has no actual load. The loading page holds the line, so nothing moves when the forecast arrives.
- The note on a missing forecast says when the next forecast is expected if the pipeline runs: between 12:00 and 21:00 today before noon, by 21:00 today in the afternoon, and between 12:00 and 21:00 tomorrow from 21:00 on.
- `make backup` copies the data volume of the live stack into `data/backups/<UTC timestamp>/`. It stops the pipeline service for the copy and starts it again afterwards, also when the copy fails, and refuses while a run is in progress. The operations guide describes how to restore a backup.
- A run records a warning when it skips the forecast because the training history is too short, and when it skips the backtest because no day can be scored yet. Both reach `gridload status`, `last_load_run.issues` in `GET /api/v1/status` and the dashboard footer, and leave the run status `ok`; before, they were only logged.
- The dashboard is published at https://gridload.dekaport.dev, and the README links to it. The operations guide describes the Cloudflare tunnel setup.

### Changed

- The key figures beside the forecast peak show the backtest MAPE for the day type of the shown day (workdays, Saturdays, or Sundays and holidays) and name it in their label, instead of the figures of all days. They fall back to all days when the API names no day type or the backtest has no figure for it.
- Below 1181 px the key figure panel no longer keeps an empty band for the note on days with input gaps; the degraded notice, also on days the baseline serves, now says that the backtest figures assume complete inputs.
- Up to 640 px the note on days without a forecast stands after the chart frame instead of under the day selector, so it no longer pushes the loading chart frame down when the list of days arrives before the forecast.
- `make prod-check` takes the serving snapshot from the running API container of the live stack when `GRIDLOAD_DATA_DIR` is not set, so the browser checks run on current data. Without a live stack it uses `data/serving.duckdb` and fails if that file is older than 7 days.
- The dashboard listens on `127.0.0.1:8530` instead of 8460, `make prod-check` uses port 8531 instead of 8461, and the browser tests port 8532 instead of 8471, so the stack no longer collides with other local services on those ports. A `compose.override.yaml` copied from an earlier example still sets 8460: change its port to 8530 or copy the example again.
- The image scan in `make prod-check` no longer mounts the Docker socket into Trivy: it scans each image as a `docker save` tar in a container without network, read-only and without capabilities. HIGH findings with a fixed version now fail the check like CRITICAL ones, unless `.trivyignore` accepts them with a reason and a review date; it accepts the two Caddy findings CVE-2026-78661 and CVE-2026-116587. Findings without a fix are counted, not listed. Trivy moves from 0.68.1 to 0.76.2.
- Runtime dependencies updated: DuckDB 2.0.1, Polars 2.2.0, NumPy 2.5.5 and holidays 0.109 (the German public holidays of 2024 to 2027 are unchanged); the dashboard builds with Vite 8.4.0.
- The pipeline healthcheck also fails when the newest forecast does not cover the day due, the rule of the dashboard note on a missing forecast: the current Berlin day, and from 21:00 Berlin time the next day. Before, a forecast step that failed or was skipped every day left the container healthy indefinitely, because such runs are `ok` or `partial`. The heartbeat file records the delivery day of the newest LightGBM run (`newest_forecast_day`). Without a recorded forecast (a new volume, or a heartbeat of an earlier version) the condition holds before 21:00. An unhealthy pipeline restarts nothing; see [Operate the pipeline](docs/how-to/operate.md).
- Behind the Cloudflare tunnel, the per-client limits of the API count each visitor: Caddy takes the client address from `CF-Connecting-IP` when the request comes from the host or a container of the stack, and sends the API only that address in `X-Forwarded-For`. Before, all visitors through the tunnel shared the host's address and one limit. Requests without the header still count by their own address.
- Dashboard design: a faint wash in the line colour under the served forecast in the main chart, which draws in with the line; the load curve behind the forecast peak has a filled body, a stronger tint and sweeps in once from the left; the backtest MAPE bars fill in once when their values arrive; the model rows of the backtest table are tinted in the model colour. Under reduced motion nothing moves, and text keeps its contrast.
- Dashboard design: fallback faces matched to the metrics of the web fonts keep the text in place when the fonts arrive late (layout shift 0.17 at 390 px with a font delay of 500 ms before, at most 0.001 now); on days with input gaps the backtest caveat no longer makes the headline taller from 1181 px; the faint load curve behind the forecast peak is left out up to 1300 px instead of 1180 px; a failed forecast keeps the frame of the key figure panel; numbers, percentages, dates and times no longer break inside at 320 px; the price summary keeps the measure of the other prose.

### Fixed

- A malformed SMARD response (a body that cannot be decoded, invalid or deeply nested JSON, an out-of-range number or timestamp) no longer stops the whole run: it is logged as an error of that one file, like other invalid files, and the other series are loaded and published. Before, such a file ended the run without a snapshot, and every later run failed on it again.
- A SMARD response larger than 350,000 bytes, as received or after decompression, is rejected and logged as an error of that file, and a request whose body takes longer than 60 seconds is retried like a timeout. The largest response measured on 5 December 2026 had 16,886 bytes. Before, only each single read had a time limit, so a source that sent data slowly could hold a run until its limit of 3 hours.

## [0.1.5] - 2026-12-05

### Added

- When the newest forecast is older than the day due, the dashboard says so below the headline: it names the days for which no forecast was issued and the day of the newest forecast. Before, a stopped pipeline left the forecast of an earlier day on the page as if it were current, next to a fresh data time.
- A run that skips the forecast because no load value of the 24 hours before the cutoff is available records a warning (`forecast for <day> skipped: ...`). It reaches `gridload status`, `last_load_run.issues` in `GET /api/v1/status` and the dashboard footer, and leaves the run status `ok`.
- Forecast runs in `/forecasts` and the last forecast in `/status` carry `last_load_ts`: the start of the newest load hour that had ended by the cutoff and was loaded when the forecast was issued. It is `null` for baseline runs and for runs stored before this version.

### Changed

- After a stall of the load before the cutoff, the degraded notice names the time after which the load values were missing, and the backtest figures beside a forecast with missing inputs say that the backtest assumes complete inputs.
- The backtest method sentence on the dashboard and in the backtest report states that every hour up to the cutoff is assumed to have been published by noon.
- The notice on degraded runs stored before 0.1.4 states the consequence directly when a lag or mean other than the previous day's load was missing.
- The README and the operations guide state that the newest forecast is the current day's only if the pipeline ran the afternoon or evening before.
- Dashboard design: the faint load curve of the headline ends before the key figure panel instead of running behind it, and is left out between 641 and 1180 px. On wide screens the error spread of the backtest takes a row across both columns, so no empty column remains under the hourly chart. A dot marks the data time in the header and pulses three times after loading (not with reduced motion). The loading headline shows the frame of the key figure panel, the peak figure is set in the text colour on days the baseline is served, focus moves to the section heading when Retry brings a section back, and the error spread table fits a 320 px screen.
- The Python image builds on a newer `python:3.15-slim-trixie` base image (still Python 3.15.2) with uv 0.13.10, and the API runs on FastAPI 0.165.0 with Pydantic 2.14.4.

### Fixed

- The Python image upgrades OpenSSL to 3.5.10-1~deb13u1 and the web image OpenSSL to 3.5.10-r0 and BusyBox to 1.37.0-r32, which fix CVE-2026-107494, CVE-2026-124709 and CVE-2026-140044 (high) in the base images. The zlib1g upgrade is dropped because the new base image ships the fix.
- Text that appeared after the page had loaded, such as a notice in bold, could wrap anew once its font face arrived; the page now requests every font face at start.
- Development dependencies cross-spawn and minimatch are updated for security advisories (they are not part of the served page).

### Known issues

- The Caddy binary in the web image still contains golang.org/x/net with CVE-2026-78661 and go-jose with CVE-2026-116587 (high); no Caddy release with fixed versions is available yet.

## [0.1.4] - 2026-11-28

### Added

- The dashboard section on accuracy shows how far the misses go for the model, the baseline and the SMARD forecast: the bias, the error that 19 hours out of 20 stay within, the largest miss and the share of hours more than 5 % off. A short reading says what margin to allow when the forecast is used as a reference, and that the figures cover one backtest period. A backtest stored before this version is recomputed by the pipeline after the update (at most one attempt a day, like the weekly refresh), so the spread appears without waiting for the weekly refresh.
- `GET /api/v1/backtest/metrics` returns the same figures per model in the new field `error_distribution`, computed like the error distribution of the backtest report. It is `null` for a backtest stored before this version.
- Forecast runs in `/forecasts` and the last forecast in `/status` carry `served_model`: which values are the forecast of the day.
- `scripts/stall_replay.py` replays a stall of the SMARD load before the cutoff and scores the forecast it leaves.
- `last_load_run` in `GET /api/v1/status` counts the `errors` and `warnings` of the last pipeline run and lists the first five as `issues`, and the OpenAPI document describes each run status. The dashboard footer names the reason next to the run status, for example a day for which SMARD published no prices. `gridload status` lists `warnings_last_run` apart from `errors_last_run`, and `gridload run` prints both counts.

### Changed

- The warehouse moves to schema version 2 on the first start (a new table for the error distribution; existing tables are unchanged). [Operate the pipeline](docs/how-to/operate.md) describes how to undo it.
- The warehouse then moves to schema version 3, which lets the load log record errors that belong to no series, such as a failed forecast step, so they reach the status. The code before it keeps working on a migrated warehouse; [Operate the pipeline](docs/how-to/operate.md) describes how to undo it.
- A gap that SMARD left in a week that ended in the last seven days is now a warning and no longer makes the run `partial`. A run with only warnings is `ok`, so a `partial` run always means that something failed, such as an older chunk or the forecast step.
- The SMARD client asks only for gzip compression.
- The API runs on FastAPI 0.163.1.
- The command line help describes each command without markup, names the backtest refresh of `gridload run`, the errors and warnings in `gridload status` and the limits of `--days`, and `scripts/backtest.py --help` explains every option with its default.
- The degraded notice on the dashboard says what the missing inputs mean for the values shown: that the baseline is shown in place of LightGBM, or, when LightGBM was kept with only the previous day's load missing, how much its error grew in a replay of short stalls (indicative figures, from one model trained before the replayed days). The previous text only said the forecast may be less accurate than the backtest suggests.
- The forecast explanation states that the backtest assumes SMARD published every hour up to the cutoff on time.
- Dashboard design: the peak figure is set heavier with its unit and hour word set back, the key figures sit in a small panel with a bar per forecast in proportion to its error, a dotted line drops from the peak dot to its hour, and the page has a soft colour backdrop with a lit forecast frame in dark mode. Section rules draw in as they scroll into view (not with reduced motion), buttons and the day list react to hover and press, and the day list has its own chevron. A failure now shows its notice in the place of the section it concerns and keeps the page from moving, on phones the tooltip of the forecast chart floats above the chart, the "Show data" toggle shares the last line above its chart, the data time keeps one line at 320 px, hard coal is lighter in the dark generation chart, and the backtest introduction sits beside the hourly chart on wide screens.

### Fixed

- The Python image upgrades libzstd1 to 1.5.7+dfsg-1+deb13u1, which fixes CVE-2026-124851 (high) in the Debian base image.
- The OpenAPI description of `age_seconds` named only forecast series as negative; the day-ahead price is negative too, because it is published ahead of its delivery time.
- When the list of forecast days failed together with other sections, the dashboard showed two Retry controls. The shared error notice now names the list of forecast days too, and its one Retry reloads everything that failed. A failure of the day list alone keeps its own note.
- `gridload backtest --days` and `scripts/backtest.py --days` ended with a traceback for very large values. Both now reject windows longer than 36500 days with a clear message and exit code 2 before anything is written; `gridload backtest` also exits with 2 instead of 1 for windows shorter than seven days.
- When the load stalled for more than six hours before the cutoff, or an input other than the previous day's load had a gap, including an isolated gap in older history, the forecast read the missing inputs as zero load and came out too low: in a replay of a 23 hour stall over 31 days (indicative, one model trained before the replayed days) it was on average 3.5 GW too low and worse than the baseline on 28 of 31 days. In that case the pipeline now serves the baseline (same hour last week) instead, and the dashboard names it in the headline, the chart and the notice.

## [0.1.3] - 2026-11-24

### Added

- The dashboard section on accuracy says in one sentence how far the model misses an hour on average and how that compares with the baseline and, on the hours SMARD covers, with the SMARD forecast. The sentence is computed from the stored backtest, so it follows the weekly update.
- The OpenAPI document describes every field of a forecast point (LightGBM, baseline, SMARD forecast, actual load) with its unit and when it is null.

### Changed

- The page no longer jumps while it loads: the placeholders take the size of the content they stand for, the header keeps one shape whether or not data are available, and loading notices sit inside the first frame instead of pushing the sections down. This holds on the normal, stale, first-start and failed-status paths.
- The dashboard has a reworked look: the day selector is one joined control, the theme choice sits on a track, "Show data" is a text toggle above each chart instead of a button inside it, tooltips show line samples as in the legends, the header is more compact on phones, and the dark theme uses calmer colours for the generation mix. In the dark theme the model line glows softly, and with motion allowed a single ring marks the forecast peak once the lines have drawn in. Hours in which SMARD published no price are hatched.
- The README and the forecast explanation read the backtest figures around the forecast timing: the forecast is computed only after the day-ahead auction has closed at 12:00, so it serves as an independent reference and not as an input to bids. This replaces the 0.1.2 wording that named the figures as relevant for sizing positions and reserves, which a national load forecast computed after the auction does not serve.
- The command line reference lists all options of `scripts/backtest.py`, including the rows file that the metric cross-check reads.
- The build image uses uv 0.13.9.

### Fixed

- The price line ran one hour into the shaded span of prices not yet published; it now ends where that span begins.
- `scripts/backtest.py --days` accepted 0 or negative values and then overwrote the committed report with an empty run. It now rejects windows shorter than seven days, as `gridload backtest` does, before anything is written.
- The internal forecast step returned the run id of the baseline instead of the model run; it now returns the model run and reads its details by that id.
- The dashboard note under the backtest table said the model is scored with the load values as stored today, as did the 0.1.2 notes; it is the model's inputs that use them.

### Security

- SECURITY.md names the two high vulnerabilities in the Caddy binary of the web image that no Caddy release fixes yet.

## [0.1.2] - 2026-11-23

### Added

- The backtest report gives, per forecast, the mean bias, the 95th percentile and the largest absolute hourly error and the share of hours that miss by more than 5 %, next to MAE and MAPE. Over the backtest year the model misses by 4,134 MWh or more in one hour in twenty and by more than 5 % in 18.3 % of hours, figures that matter more for sizing positions and reserves than the mean error. The README and the forecast explanation say how to read these figures and what the forecast is suited for.
- `scripts/backtest.py --last-day YYYY-MM-DD` fixes the end of the backtest window, and the report records a SHA-256 fingerprint of its input data. The committed report can be reproduced with the documented commands, and a rerun shows whether a different result comes from different data.
- The dashboard names delivery days for which no forecast was issued, for example after the pipeline was stopped, instead of skipping them silently in the day selector. The operations guide explains when a delivery day is forecast and that a missed day is not forecast later.
- While the dashboard loads, each section shows placeholder blocks in the layout of its content instead of a single line of text.

### Changed

- The price chart tells a source gap from prices that are not yet due. Hours whose prices SMARD should already have published but has not are shaded lighter, labelled "No price published by SMARD" and named in the summary with the number of hours covered, instead of being shown as "Not yet published" or as an unlabelled hole. The chart shows all published prices up to the end of today, not only the hours for which generation data exists.
- The backtest caveats are stated with their direction: the model is scored with load values as stored today, including later corrections it would not have had at the cutoff, which can favour the model; the SMARD forecast is scored with the values SMARD publishes now, which may favour SMARD. The dashboard note under the backtest table names both.
- The documentation states that regional public holidays are not modelled, so the forecast treats days such as Corpus Christi as ordinary working days.
- The forecast chart marks the peak hour named in the headline, uses whole 5 GW steps on its axis, draws its lines in one after another (not with reduced motion), and shows the hour under the pointer on the axis. The tooltip stays at the top of the chart on the side away from the pointer, so it no longer covers the lines being read. The forecast peak is larger and the chart frames have rounded, raised surfaces.
- Each client address may hold at most half of the API's 100 MiB budget for responses being built or waiting to be sent, cached responses included. One address that requests large responses and does not read them could previously fill the budget and get every other client's data requests refused.
- The pipeline healthcheck no longer imports the forecast stack: one probe took about 0.1 s of CPU and 21 MB instead of 0.65 s and 105 MB, measured on the host.

### Fixed

- A single missing hour inside the price chart is no longer drawn with the price of the hour before.
- The gap before an opening parenthesis or a vertical bar is visible again throughout the dashboard; the display font's narrow word space had swallowed it.
- The documentation of the late forecast issue, the rows of `load_log` and the script table of the CLI reference match the code.

## [0.1.1] - 2026-11-21

### Added

- `/forecasts` and `/status` report whether a forecast was issued with incomplete inputs (`degraded`) and which input checks failed (`degraded_checks`), so a client can mark such a forecast instead of presenting it as complete. Both are `null` for baseline runs and for runs stored before the checks were recorded.
- The OpenAPI description explains `issued_at` (the forecast origin, 12:00 on the day before delivery) and `created_at` (when the pipeline computed the forecast), so a client no longer takes the origin for the time the forecast became available.
- `make prod-check` first runs the browser checks of the production build with fixture data (`make e2e`, also available on its own), which cover the clock-change day, the degraded, stale and busy notices and unpublished prices.
- The dashboard marks a forecast that was computed with incomplete load data and names the missing inputs in plain words, so a reader knows it may be less accurate than the backtest suggests.
- Next to the forecast peak, the dashboard shows the backtest MAPE of the model, the baseline and the SMARD forecast, so the peak can be read against how accurate each forecast has been. The values are the same as in the backtest table further down. They sit beside the peak wherever there is room, which keeps the forecast chart above the fold at 1024 px window width, and their place is kept while the backtest loads, so the chart does not move down when they arrive.
- The dashboard has a favicon, a page description and a browser bar colour for the light and the dark theme.

### Changed

- A trailing slash on an API path, such as `/api/v1/series/`, now returns 404 instead of a redirect.
- Busy 503 responses of the API carry `Retry-After: 1`, so clients know when to retry.
- The forecast peak and its hour are the largest text on the dashboard, set in the colour of the model line, with the sentence that introduces them smaller above; the section is named by a small label instead of repeating the page title. Headings no longer leave a single word such as the hour alone on a line. On wide screens the page is centred instead of leaving an empty band on the right.
- Old data is announced in a band across the page instead of only in a small note in the header; the time of the data is then named only in that band. Before the first snapshot, the page shows the forecast section with the first-start text and an empty chart frame instead of a single line. Without a freshness line, the theme switch lines up with the page title.
- Buttons, the day list and the theme switch have borders with at least 3:1 contrast in both themes, so they read as controls. The dark theme uses the same contrast order as the light one for muted text and the baseline and SMARD lines.
- The forecast chart has calmer grid lines, the forecast lines draw in once when the page opens (not with reduced motion), and the tooltips stand off the chart with their own background, a visible border and a shadow.
- The price chart shades the hours for which SMARD has not yet published prices and names the last published hour below the chart, so its early end no longer looks like a rendering fault. When prices turn negative, the zero line is drawn darker than the other grid lines. The price summary states once that each hourly price is the mean of four quarter hours.
- With only one forecast day, the dashboard names the day as plain text instead of showing two buttons that can never be used.
- While the dashboard loads, each section keeps about the height of its charts free, so the page no longer jumps when the data arrives. In every error notice the Retry button sits below the message.
- Opened data tables keep their column names in view while they scroll. The backtest table keeps a readable width when it is stacked under the text, and its box is a keyboard stop only when it actually scrolls sideways.
- The web server compresses responses with gzip only. Under `make loadtest` the zstd encoders took the web container past its 128 MiB memory limit, while gzip peaked at 56 MiB, so a client asking for zstd could exhaust that limit with parallel large downloads.
- Repeated large data requests, such as one year of all series hourly, are answered from an in-memory cache of at most 32 MiB until the next snapshot, so they no longer wait for one of the two slots for large requests. Under `make loadtest` the median of that request dropped from 3344 ms to 156 ms.
- The pipeline and API image installs its Debian packages at exact versions, so a package changes only with a commit and two builds of the same commit get the same packages. When Debian replaces a pinned version, the build fails until the pin is updated (see the development guide).
- The pipeline and API image runs on Python 3.15 instead of 3.14. The backtest in this image reproduces `reports/backtest.json`, `reports/backtest.md` and the scored rows byte for byte. Local development still works with Python 3.14.

### Fixed

- When several sections fail for the same reason, such as an unreadable snapshot, the dashboard shows one error notice with one Retry that reloads all of them, instead of one identical notice per section. Each section it covers points to it in one quiet line instead of ending at its title.
- On phone-width screens, the forecast chart on clock-change days keeps its 00:00 and 06:00 labels (it labels every sixth hour there), the clock-change label no longer runs into the GW unit, and the "Not yet published" label of the price chart sits above the chart instead of over the prices. Between 761 and 900 px window width, the backtest table uses short row names, so "Sundays and holidays" no longer wraps to three lines.
- Response cache and ETag are keyed by the validated parameters, so unknown parameters or a different parameter order no longer bypass the cache or evict its entries.
- On the 25-hour day of the autumn clock change, the dashboard names the two 02:00 hours with their UTC offset in the headline, the chart and the clock-change note, and a dashed line marks the change in the chart. The note sits with the legend directly above the chart and repeats the dashed line as its key. The time axis keeps its three-hour rhythm instead of showing two identical 02:00 labels.
- Between 641 and 760 px window width, the backtest table no longer needs sideways scrolling, and the page itself no longer scrolls sideways by a few pixels at 641 to 644 px.
- Hourly values in the API are exact: `43648.21` instead of `43648.21000000001`. Two snapshots of the same data now give the same values to the last digit, so a client comparing them sees no spurious changes. Forecast inputs and backtest results are unchanged.
- Restarting the API container no longer invalidates the ETags that clients hold. The image build stores a hash of the code and the locked dependencies as the build id, so only an image with changed code makes clients download data again.
- Values that SMARD withdraws from a recent week of a series other than the grid load no longer fail the run and, after 26 hours, mark the pipeline container unhealthy while load data and forecasts are fine. The run is now `partial` and the error is still shown in `gridload status`; withdrawals in the grid load still fail the run.
- Publishing the snapshot removes files left by an earlier crashed or failed publish, writes the snapshot completely into its file before it replaces `serving.duckdb`, and leaves no temporary files behind when it fails.

### Security

- Responses that the web server answers itself, such as a missing asset, a refused method or a 502 while the API is down, carry the same security headers as all other responses and no longer name the server.
- One client can no longer crowd out others: the API allows each client address at most 16 data requests in progress, out of 64 in total, and answers further ones with the usual JSON 503. With `scripts/loadtest_abuse.py` on the `make prod-check` stack (21 November 2026), while one container held 100 parallel connections to `/forecasts/days` for 10 seconds, a second container received 200 for all 212 of its requests in two runs (see SECURITY.md). Locally all browsers on the host count as one client; behind another proxy all clients share one limit unless that proxy is trusted (see SECURITY.md).
- The API takes the client address from `X-Forwarded-For` only on connections from the web container, at a fixed address on an internal network. A client cannot choose the address it is counted under by sending that header, and the API logs show the client address instead of Caddy's.
- The API container has no network access beyond the web container: it no longer reaches the internet, and the pipeline and other containers no longer reach it.
- One client can no longer take down or block the stack with connections: Caddy closes connections without a complete request header after 10 seconds, holds at most about 4,000 at a time, and keeps its connections to the API below uvicorn's limit, so `/health` and `/status` keep answering under 400 connections from one client. The web container has 256 MiB instead of 128 MiB, enough for 9,000 half-open connections from one client, which `make prod-check` now checks.
- One client address holds at most two of the eight query slots, so a client keeping many medium-sized requests in flight no longer slows everyone else down: with `scripts/loadtest_abuse.py` on the `make prod-check` stack, another client's forecast took 80 ms in the median instead of 2,062 ms (11 ms without the load).
- All containers have CPU limits, and every pipeline run is stopped after 3 hours, so a source that answers too slowly cannot stall the hourly updates.

## [0.1.0] - 2026-11-20

### Added

- Data pipeline for 15 SMARD series (grid load, SMARD load forecast, twelve generation sources, day-ahead price): strict validation of every weekly chunk, quarter-hour storage in UTC with corrections as revisions, permanent source gaps kept as gaps and logged, hourly scheduled runs, atomic read-only snapshot.
- Day-ahead forecast of the hourly grid load with LightGBM, with 12:00 Europe/Berlin as origin and only hours that ended by 10:00, a same-hour-last-week baseline, and forecasts marked as degraded when key inputs are missing.
- Rolling-origin backtest over the last 365 days with leak tests and a scikit-learn cross-check; report in `reports/backtest.md`.
- Read-only HTTP API (FastAPI) with validated parameters and range limits, load shedding that keeps the health check available, and ETag revalidation; documented in `openapi.json`.
- Dashboard (React, TypeScript): forecast against actual load, baseline and SMARD forecast, backtest accuracy, generation mix and prices of the past week, data freshness and attribution, light and dark theme, mobile layout.
- Docker Compose stack with Caddy, healthchecks, memory limits, log rotation and non-root containers; local quality gates `make verify-fast` and `make verify` with style and secret scans; production-like check with image scan, and load test; seven-day wait period for new dependency versions.
- Documentation: tutorial, how-to guides, reference and explanation.

[Unreleased]: https://github.com/deka641/grid-load-forecast/compare/v0.1.6...HEAD
[0.1.6]: https://github.com/deka641/grid-load-forecast/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/deka641/grid-load-forecast/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/deka641/grid-load-forecast/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/deka641/grid-load-forecast/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/deka641/grid-load-forecast/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/deka641/grid-load-forecast/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/deka641/grid-load-forecast/releases/tag/v0.1.0
