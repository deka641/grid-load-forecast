"""A load stall before the cutoff: when LightGBM is replaced by the baseline and when not."""

import json
from datetime import date, timedelta
from typing import Any

import duckdb
import numpy as np
import pytest

from gridload import timezones as tz
from gridload.forecast import calendar as cal
from gridload.forecast.features import FEATURES, day_features
from gridload.forecast.model import ALLOWED_MISSING, FeatureStore, fallback_features, predict, train
from gridload.forecast.service import issue_forecast, load_history, training_start
from tests import synthetic

DAY = date(2025, 4, 30)


def _stalled_warehouse(hours: int) -> duckdb.DuckDBPyConnection:
    """Synthetic warehouse without the load of the ``hours`` hours before the cutoff of DAY."""
    con = synthetic.warehouse(date(2025, 1, 1), DAY)
    con.execute(
        "DELETE FROM observations WHERE series_key = 'load' AND ts_utc >= ?",
        [cal.cutoff_for(DAY) - timedelta(hours=hours)],
    )
    return con


def _runs(con: duckdb.DuckDBPyConnection) -> dict[str, tuple[dict[str, Any], int]]:
    rows = con.execute(
        "SELECT r.model, r.details, count(f.value) FROM forecast_runs r "
        "LEFT JOIN forecasts f USING (run_id) GROUP BY r.model, r.details"
    ).fetchall()
    return {model: (json.loads(details), n) for model, details, n in rows}


def test_training_rows_miss_only_lag_1d() -> None:
    # The premise of the rule: in normal operation only lag_1d is missing in training.
    con = synthetic.warehouse(date(2025, 1, 1), DAY)
    load = load_history(con, "load")
    store = FeatureStore.build(load, cal.days_between(training_start(load), DAY))
    training = store.matrix[store.training_mask(DAY - timedelta(days=2))]
    missing = [f for f, m in zip(FEATURES, np.isnan(training).any(axis=0), strict=True) if m]
    assert missing == list(ALLOWED_MISSING)


def test_missing_value_of_an_unseen_feature_is_read_as_zero() -> None:
    # Why the model must not be used then: LightGBM predicts as if the value were 0 MWh.
    con = _stalled_warehouse(23)
    full = load_history(synthetic.warehouse(date(2025, 1, 1), DAY), "load")
    store = FeatureStore.build(full, cal.days_between(training_start(full), DAY))
    mask = store.training_mask(DAY - timedelta(days=2))
    booster = train(store.matrix[mask], store.labels[mask])
    rows = day_features(load_history(con, "load"), DAY).matrix
    zeroed = rows.copy()
    for name in fallback_features(rows):
        column = FEATURES.index(name)
        zeroed[:, column] = np.nan_to_num(zeroed[:, column], nan=0.0)
    stalled = predict(booster, rows)
    np.testing.assert_array_equal(stalled, predict(booster, zeroed))
    assert stalled.mean() < predict(booster, store.matrix[store.day_mask(DAY)]).mean()


def test_fallback_features_ignore_only_the_allowed_missing() -> None:
    rows = np.ones((2, len(FEATURES)))
    rows[1, FEATURES.index("lag_1d")] = np.nan
    assert fallback_features(rows) == []
    rows[0, FEATURES.index("mean_24h")] = np.nan
    rows[1, FEATURES.index("last_value")] = np.nan
    assert fallback_features(rows) == ["mean_24h", "last_value"]


def test_old_source_gap_in_training_does_not_switch_the_guard_off() -> None:
    # A day without load in February leaves lag_2d, mean_24h and last_value missing in a
    # few training rows. The model still has barely learned from them, so a long stall
    # must still serve the baseline.
    con = _stalled_warehouse(23)
    gap = tz.local_midnight(date(2025, 2, 10))
    con.execute(
        "DELETE FROM observations WHERE series_key = 'load' AND ts_utc >= ? AND ts_utc < ?",
        [gap, gap + timedelta(days=1)],
    )
    load = load_history(con, "load")
    store = FeatureStore.build(load, cal.days_between(training_start(load), DAY))
    training = store.matrix[store.training_mask(DAY - timedelta(days=2))]
    missing = np.isnan(training).any(axis=0)
    assert all(missing[FEATURES.index(f)] for f in ("lag_2d", "mean_24h", "last_value"))
    assert issue_forecast(con, DAY, degraded=True) is not None
    details, model_points = _runs(con)["lightgbm"]
    assert details["served_model"] == "baseline_week"
    assert model_points == 0


def test_long_stall_serves_the_baseline() -> None:
    con = _stalled_warehouse(23)
    assert issue_forecast(con, DAY, degraded=True) is not None
    runs = _runs(con)
    details, model_points = runs["lightgbm"]
    assert details["degraded"] is True
    assert details["served_model"] == "baseline_week"
    assert {"lag_2d", "mean_24h", "last_value"} <= set(details["fallback_features"])
    assert "lag_1d" not in details["fallback_features"]
    # No LightGBM values are stored; the baseline run holds the forecast of the day.
    assert model_points == 0
    assert runs["baseline_week"][1] == len(tz.day_hours(DAY))


@pytest.mark.parametrize("hours", [1, 3, 6])
def test_short_stall_keeps_lightgbm(hours: int) -> None:
    # Up to six hours only lag_1d and the newest hour are missing; the model has seen
    # lag_1d missing in training and handles it.
    con = _stalled_warehouse(hours)
    assert issue_forecast(con, DAY, degraded=True) is not None
    runs = _runs(con)
    details, model_points = runs["lightgbm"]
    assert details["degraded_checks"] == ["cutoff_hour_missing", "lag_1d"]
    assert details["served_model"] == "lightgbm"
    assert details["fallback_features"] == []
    assert model_points == len(tz.day_hours(DAY))


def test_complete_inputs_serve_lightgbm() -> None:
    con = synthetic.warehouse(date(2025, 1, 1), DAY)
    assert issue_forecast(con, DAY) is not None
    details, model_points = _runs(con)["lightgbm"]
    assert (details["served_model"], details["fallback_features"]) == ("lightgbm", [])
    assert model_points == len(tz.day_hours(DAY))
