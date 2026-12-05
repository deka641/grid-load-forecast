# Command line

The `gridload` command is installed with the package (`uv run gridload ...` locally, `docker compose exec pipeline gridload ...` in the stack). It exits with 0 on success, 1 if the command failed (a failed or aborted run, an unhealthy pipeline, or no backtest stored) and 2 for invalid arguments or unknown series. `--days` of a backtest accepts 7 to 36500 days; a window longer than the available history scores only the days that history covers.

| Command | What it does |
|---|---|
| `gridload run` | The scheduled job: load data, issue the forecast when due, refresh a stale backtest, publish the snapshot |
| `gridload ingest [--series KEY ...] [--refetch-weeks N] [--accept-withdrawals]` | Load missing chunks, chunks stored while still open, and the newest N weeks again (default 4); optionally accept values SMARD removed, in completed weeks and in the open week beyond a short tail at its end ([procedure](../how-to/operate.md#accept-values-that-smard-removed)) |
| `gridload backfill [--since YYYY-MM-DD] [--series KEY ...]` | Load the history, optionally from a start day |
| `gridload backtest [--days N]` | Run and store the backtest over the last N days (7 to 36500, default 365) and republish the snapshot |
| `gridload status` | Print the state of the published snapshot as JSON: recent runs, coverage per series, errors and warnings of the last run (`errors_last_run`, `warnings_last_run`) |
| `gridload healthcheck` | Exit 0 if the pipeline is healthy (used by the container healthcheck) |

All commands that write need exclusive access to the warehouse. While the hourly job runs, a second writing command fails with a DuckDB lock error; run it again afterwards. `gridload status` reads the snapshot and always works.

## Scripts

| Script | Purpose |
|---|---|
| `scripts/backtest.py [--days N] [--last-day YYYY-MM-DD] [--warehouse PATH] [--out DIR] [--rows PATH]` | Backtest on the local warehouse (default `data/warehouse.duckdb`); writes `backtest.json` and `backtest.md` with a fingerprint of the input data to `--out` (default `reports/`), and the scored hours to `--rows` (default `data/backtest_rows.csv`) for `scripts/crosscheck_metrics.py` |
| `scripts/stall_replay.py --last-day YYYY-MM-DD [--days N] [--stall-hours H ...] [--warehouse PATH]` | Removes the load of the given hours before each cutoff of the last `--days` delivery days (default 31; stalls default 3 and 23 hours) and prints MAPE and bias of LightGBM with complete and with stalled inputs, of the forecast the pipeline serves, and of the baseline; one model trained before the window, so indicative |
| `scripts/crosscheck_metrics.py` | Recomputes MAE and MAPE of the backtest report with scikit-learn in a separate environment, and the error distribution with the standard library |
| `scripts/record_fixtures.py` | Records the SMARD responses used as test fixtures |
| `scripts/smoke.py` | Live check against SMARD (`make smoke`) |
| `scripts/loadtest.py` | Load test against an isolated stack (`make loadtest`) |
| `scripts/export_openapi.py` | Writes `openapi.json` (`make openapi`) |
| `scripts/prod_check.sh` | Production-like build and checks on an isolated stack on port 8531 (`make prod-check`), with the serving snapshot of the live stack unless `GRIDLOAD_DATA_DIR` is set |
| `scripts/backup.sh` | Copies the data volume of the live stack into `data/backups/<UTC timestamp>/`, with the pipeline service stopped meanwhile (`make backup`) |
| `scripts/loadtest_abuse.py` | Abusive clients against the prod-check stack, run by `scripts/prod_check.sh` from containers on its network; modes `halfopen` (unfinished request headers held open), `flood` (keep-alive connections requesting without pause) and `probe` (what an ordinary visitor sees meanwhile) |
| `scripts/check_style.py`, `scripts/check_coverage.py`, `scripts/check_bundle_size.py` | Gate helpers called by `make verify`: no emojis or em and en dashes in text files, per-directory coverage, gzip size budget of the frontend |
