# Data model

The warehouse (`warehouse.duckdb`) is created by versioned SQL migrations in `src/gridload/pipeline/migrations/`, recorded in `schema_version`. All timestamps are `TIMESTAMPTZ` in UTC; conversion to Europe/Berlin happens only in API responses and the dashboard.

## Tables

| Table | Content | Key |
|---|---|---|
| `series` | Catalog of ingested series: filter id, region, label, unit, category, aggregation (`sum` or `mean`) | `series_key` |
| `raw_chunks` | Latest verbatim response per weekly chunk (zlib-compressed JSON), time of the last fetch (also for unchanged responses) and SHA-256 | `series_key, resolution, chunk_ts` |
| `observations` | Cleaned quarter-hour values with `updated_at` and a `revision` counter that increases on every correction | `series_key, resolution, ts_utc` |
| `load_runs` | One row per pipeline run: mode, start, end, status (`running`, `ok`, `partial`, `failed`, `aborted`) | `run_id` |
| `load_log` | One or more rows per chunk and run: the load result (`loaded`, `unchanged` or `error`) and, for a gap in a week that ended within seven days, an additional `warning` row, which does not change the run status; values written, message (source gaps, removed values, error text). Errors of the run itself (a failed follow-up step, a source that stopped answering) and its warnings (a forecast skipped because no load value of the 24 hours before the cutoff is available or the training history is too short, a backtest skipped because the history is too short to score a day) have `series_key` and `chunk_ts` NULL (from schema version 3) | none |
| `forecast_runs` | One row per issued forecast and model: origin (`issued_at`, 12:00 on the day before delivery), local delivery day, time the pipeline computed it (`created_at`), details as JSON (cutoff, training rows, parameter hash, `degraded` and the `degraded_checks` that triggered it, `served_model` and the `fallback_features` that made the pipeline serve the baseline, `last_load_ts`, the start of the newest load hour that ended by the cutoff, in UTC; a model run with `served_model` `baseline_week` has no rows in `forecasts`) | `run_id` |
| `forecasts` | Hourly forecast values in MWh per hour | `run_id, target_ts_utc` |
| `backtest_runs` | One row per stored backtest: evaluation period and configuration as JSON | `run_id` |
| `backtest_metrics` | MAE (MWh per hour), MAPE (percent) and number of scored hours per model and scope | `run_id, model, scope, scope_value` |
| `backtest_errors` | Error distribution per model, on the hours of its `overall` metrics: bias (mean of forecast minus actual), 95th percentile and largest absolute error (all MWh per hour), percent of hours with an absolute percentage error above 5 %, number of hours. Computed by the same function as the error distribution of the backtest report; runs stored before schema version 2 have no rows | `run_id, model` |

The view `hourly` derives hourly values from complete hours (four quarter hours): the sum for energies, the mean for prices.

## Series keys

| Key | SMARD filter | Category | Unit |
|---|---:|---|---|
| `load` | 410 | load | MWh |
| `load_forecast_tso` | 411 | forecast | MWh |
| `gen_lignite` | 1223 | generation | MWh |
| `gen_nuclear` | 1224 | generation | MWh |
| `gen_wind_offshore` | 1225 | generation | MWh |
| `gen_hydro` | 1226 | generation | MWh |
| `gen_other_conventional` | 1227 | generation | MWh |
| `gen_other_renewable` | 1228 | generation | MWh |
| `gen_biomass` | 4066 | generation | MWh |
| `gen_wind_onshore` | 4067 | generation | MWh |
| `gen_solar` | 4068 | generation | MWh |
| `gen_hard_coal` | 4069 | generation | MWh |
| `gen_pumped_storage` | 4070 | generation | MWh |
| `gen_gas` | 4071 | generation | MWh |
| `price_day_ahead` | 4169 | price | EUR/MWh |

Nuclear generation ended in April 2023; the series continues with zero values until it ends on 30 January 2024.

## Forecast models and backtest scopes

Models: `lightgbm`, `baseline_week` (same local hour seven days earlier) and, in backtest metrics only, `tso` (the SMARD forecast, series `load_forecast_tso`).

Scopes in `backtest_metrics`:

| Scope | Values | Meaning |
|---|---|---|
| `overall` | `all` | All scored hours of the model |
| `hour` | `0` to `23` | Local hour; `2` includes both 02:00 hours of the autumn clock-change day |
| `day_type` | `workday`, `saturday`, `sunday_holiday` | Day type of the delivery day (nationwide holidays count as Sundays) |
| `overall_tso_hours` | `all` | LightGBM and baseline on the hours that also have a SMARD forecast |

## Serving snapshot

`serving.duckdb` contains `schema_version`, `series`, `load_runs`, `forecast_runs`, `forecasts`, `backtest_runs`, `backtest_metrics`, `backtest_errors`, the quarter-hour `observations` with `series_key`, `ts_utc` and `value` only, `hourly` as a table, and the `load_log` of the last 30 runs. Price series are left out entirely when prices are switched off.

The hourly values in the snapshot, and so in the API, are rounded to the decimals their exact value has. SMARD publishes quarter-hour values with at most two decimals (in the local warehouse, no quarter-hour value of any series has more), so the hourly sum of an energy has at most two decimals and the hourly mean of a price, a quarter of a sum, at most four. The rounding therefore loses no information; it removes the floating-point noise of the summation, which would otherwise show up as 43648.21000000001 instead of 43648.21 and could differ between two snapshots of the same data. The view `hourly` in the warehouse, which the forecast and the backtest read, is not rounded, so model inputs and backtest results do not depend on it.
