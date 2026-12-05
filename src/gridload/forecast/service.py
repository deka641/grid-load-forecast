"""Warehouse access for the forecast: load history, issue forecasts, store backtests."""

import hashlib
import json
import uuid
from collections.abc import Callable
from dataclasses import asdict
from datetime import UTC, date, datetime, timedelta

import duckdb
import numpy as np
import polars as pl

from gridload import timezones as tz
from gridload.forecast import calendar as cal
from gridload.forecast.backtest import (
    MIN_TRAINING_DAYS,
    BacktestResult,
    error_summary,
    run_backtest,
)
from gridload.forecast.features import History, baseline_week, feature_gaps
from gridload.forecast.model import (
    BASELINE_NAME,
    MODEL_NAME,
    FeatureStore,
    fallback_features,
    params_hash,
    predict,
    train,
)

BACKTEST_MAX_AGE = timedelta(days=7)
MIN_TRAINING_ROWS = 28 * 24


def load_history(con: duckdb.DuckDBPyConnection, series_key: str) -> History:
    """Hourly values of one series (complete hours only) as a :class:`History`."""
    result = con.execute(
        "SELECT epoch_ms(ts_utc) AS ts_ms, value FROM hourly WHERE series_key = ? ORDER BY ts_ms",
        [series_key],
    ).fetchnumpy()
    frame = pl.DataFrame(
        {"ts_ms": result["ts_ms"], "value": result["value"]},
        schema={"ts_ms": pl.Int64, "value": pl.Float64},
    )
    return History.from_frame(frame)


def last_complete_day(history: History) -> date | None:
    """Latest local day for which every hour is present."""
    if len(history) == 0:
        return None
    day = cal.local_day(datetime.fromtimestamp(int(history.ts[-1]) / 1000, UTC))
    first = cal.local_day(datetime.fromtimestamp(int(history.ts[0]) / 1000, UTC))
    while day >= first:
        hours = tz.day_hours(day)
        if all(not np.isnan(history.value_at(ts, cal.never())) for ts in hours):
            return day
        day -= timedelta(days=1)
    return None


def resolve_last_day(load: History, requested: date | None, today: date) -> date:
    """Last delivery day of a backtest: ``requested`` if valid, else the last complete day.

    Raises ValueError if there is no complete day, or if ``requested`` is not before
    ``today``, later than the last complete day of load data, or so early that the
    backtest would have no training data.
    """
    last = last_complete_day(load)
    if last is None:
        raise ValueError("no complete day of load data")
    if requested is None:
        return last
    if requested >= today:
        raise ValueError(f"--last-day {requested} is not in the past")
    if requested > last:
        raise ValueError(f"--last-day {requested} is after the last complete day {last}")
    earliest = training_start(load) + MIN_TRAINING_DAYS
    if requested < earliest:
        raise ValueError(f"--last-day {requested} leaves no training data; use {earliest} or later")
    return requested


FINGERPRINT_SERIES = ("load", "load_forecast_tso")


def input_fingerprint(series: dict[str, History], last_day: date) -> tuple[str, int]:
    """SHA-256 over the hourly values of ``FINGERPRINT_SERIES`` up to the end of ``last_day``.

    Canonical form: one line per hour, ``<series>,<start of hour in epoch ms>,<value with
    three decimals>`` and a newline, series in the order of ``FINGERPRINT_SERIES``, hours
    ascending. Returns the hex digest and the number of hours hashed.
    """
    end_ms = int(tz.day_hours(last_day)[-1].timestamp() * 1000) + 3_600_000
    digest = hashlib.sha256()
    count = 0
    for key in FINGERPRINT_SERIES:
        history = series[key]
        for ts_ms, value in zip(history.ts.tolist(), history.values.tolist(), strict=True):
            if ts_ms >= end_ms:
                break
            digest.update(f"{key},{ts_ms},{value:.3f}\n".encode())
            count += 1
    return digest.hexdigest(), count


def due_delivery_day(con: duckdb.DuckDBPyConnection, now: datetime) -> date | None:
    """Delivery day to forecast now, or None if not yet due or already issued."""
    local_now = now.astimezone(tz.BERLIN)
    if local_now.time() < cal.ORIGIN_LOCAL_TIME:
        return None
    delivery_day = local_now.date() + timedelta(days=1)
    exists = con.execute(
        "SELECT count(*) FROM forecast_runs WHERE model = ? AND delivery_day = ?",
        [MODEL_NAME, delivery_day],
    ).fetchone()
    return None if exists and exists[0] else delivery_day


def degraded_checks(load: History, delivery_day: date, *, cutoff_hour_missing: bool) -> list[str]:
    """Reasons to mark the forecast for ``delivery_day`` as degraded (empty if none)."""
    reasons = ["cutoff_hour_missing"] if cutoff_hour_missing else []
    return reasons + feature_gaps(load, delivery_day)


def issue_forecast(
    con: duckdb.DuckDBPyConnection,
    delivery_day: date,
    *,
    now: datetime | None = None,
    degraded: bool = False,
) -> str | None:
    """Train on all days that ended before the origin day and store model and baseline runs.

    Returns the run id of the model run (not the baseline run), or None (and stores
    nothing) if there are fewer than ``MIN_TRAINING_ROWS`` training hours. ``degraded``
    means the newest admissible hour is missing. The run details record ``degraded``
    (true if any check in :func:`degraded_checks` fails, for example a hollowed week
    before the cutoff), ``degraded_checks`` and ``last_load_ts``, the start of the newest
    load hour that ended by the cutoff and was stored when the forecast was issued.

    If an input of the delivery day other than ``lag_1d`` is missing (see
    :func:`fallback_features`), the model run stores no values and its details record
    ``served_model`` ``baseline_week`` and those inputs in ``fallback_features``: the
    baseline run is then the forecast of the day. The switch covers the whole day, also
    when only some hours miss an input, so the day has one served model. Otherwise
    ``served_model`` is ``lightgbm`` and ``fallback_features`` is empty.
    """
    created = now or datetime.now(UTC)
    load = load_history(con, "load")
    if len(load) == 0:
        return None
    last_training_day = delivery_day - timedelta(days=2)
    store = FeatureStore.build(load, cal.days_between(training_start(load), delivery_day))
    mask = store.training_mask(last_training_day)
    if int(mask.sum()) < MIN_TRAINING_ROWS:
        return None
    checks = degraded_checks(load, delivery_day, cutoff_hour_missing=degraded)
    newest = load.newest_hour(cal.cutoff_for(delivery_day))
    booster = train(store.matrix[mask], store.labels[mask])
    rows = store.day_mask(delivery_day)
    targets = tz.day_hours(delivery_day)
    fallback = fallback_features(store.matrix[rows])
    model_values = predict(booster, store.matrix[rows])
    if fallback:
        model_values = np.full(len(targets), np.nan)
    forecasts = {
        MODEL_NAME: model_values,
        BASELINE_NAME: baseline_week(load, delivery_day),
    }
    details = {
        "cutoff": cal.cutoff_for(delivery_day).isoformat(),
        "training_rows": int(mask.sum()),
        "last_training_day": last_training_day.isoformat(),
        "params_hash": params_hash(),
        "degraded": bool(checks),
        "degraded_checks": checks,
        "served_model": BASELINE_NAME if fallback else MODEL_NAME,
        "fallback_features": fallback,
        "last_load_ts": newest.isoformat() if newest is not None else None,
    }
    run_ids = {model: uuid.uuid4().hex for model in forecasts}
    con.execute("BEGIN")
    try:
        for model, values in forecasts.items():
            run_id = run_ids[model]
            con.execute(
                "INSERT INTO forecast_runs VALUES (?, ?, ?, ?, ?, ?)",
                [
                    run_id,
                    model,
                    cal.origin_for(delivery_day),
                    delivery_day,
                    created,
                    json.dumps(details if model == MODEL_NAME else {"cutoff": details["cutoff"]}),
                ],
            )
            points = [
                [run_id, ts, float(v)]
                for ts, v in zip(targets, values, strict=True)
                if not np.isnan(v)
            ]
            if points:
                con.executemany("INSERT INTO forecasts VALUES (?, ?, ?)", points)
        con.execute("COMMIT")
    except Exception:
        con.execute("ROLLBACK")
        raise
    return run_ids[MODEL_NAME]


def training_start(load: History) -> date:
    """First delivery day with two weeks of history before it."""
    first = cal.local_day(datetime.fromtimestamp(int(load.ts[0]) / 1000, UTC))
    return first + timedelta(days=15)


def backtest_is_stale(con: duckdb.DuckDBPyConnection, now: datetime) -> bool:
    """True if there is no backtest with metrics younger than ``BACKTEST_MAX_AGE``, or if
    the newest one has no error distribution (stored before schema version 2)."""
    row = con.execute(
        "SELECT r.created_at, EXISTS (SELECT 1 FROM backtest_errors e WHERE e.run_id = r.run_id) "
        "FROM backtest_runs r "
        "WHERE EXISTS (SELECT 1 FROM backtest_metrics m WHERE m.run_id = r.run_id) "
        "ORDER BY r.created_at DESC, r.run_id DESC LIMIT 1"
    ).fetchone()
    if row is None:
        return True
    created_at, has_errors = row
    return not has_errors or now - created_at > BACKTEST_MAX_AGE


def run_and_store_backtest(
    con: duckdb.DuckDBPyConnection,
    *,
    days: int = 365,
    now: datetime | None = None,
    progress: Callable[[date], None] | None = None,
) -> BacktestResult | None:
    """Backtest up to the last complete day and store run, metrics and error distribution.

    Returns None and stores nothing if there is no complete day or no hour could
    be scored.
    """
    load = load_history(con, "load")
    last_day = last_complete_day(load)
    if last_day is None:
        return None
    result = run_backtest(
        load,
        load_history(con, "load_forecast_tso"),
        last_day,
        days=days,
        training_start=training_start(load),
        progress=progress,
    )
    if not result.metrics:
        return None  # nothing scored (history too short): store nothing
    run_id = uuid.uuid4().hex
    con.execute("BEGIN")
    try:
        con.execute(
            "INSERT INTO backtest_runs VALUES (?, ?, ?, ?, ?)",
            [
                run_id,
                now or datetime.now(UTC),
                result.first_day,
                result.last_day,
                json.dumps(result.config),
            ],
        )
        con.executemany(
            "INSERT INTO backtest_metrics VALUES (?, ?, ?, ?, ?, ?, ?)",
            [[run_id, *asdict(m).values()] for m in result.metrics],
        )
        # The same computation as the error distribution of the backtest report.
        con.executemany(
            "INSERT INTO backtest_errors (run_id, model, bias, p95_abs_error, max_abs_error, "
            "hours_above_5_percent, n) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [
                [run_id, model, e.bias, e.p95_abs, e.max_abs, e.share_above_5_percent, e.n]
                for model, e in error_summary(result.rows).items()
            ],
        )
        con.execute("COMMIT")
    except Exception:
        con.execute("ROLLBACK")
        raise
    return result
