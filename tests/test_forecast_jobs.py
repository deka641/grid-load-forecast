import json
import logging
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import duckdb
import numpy as np
import pytest

from gridload import cli
from gridload import timezones as tz
from gridload.config import Settings
from gridload.forecast import calendar as cal
from gridload.forecast import features, report, service
from gridload.forecast.backtest import (
    MAX_BACKTEST_DAYS,
    MIN_BACKTEST_DAYS,
    BacktestResult,
    check_backtest_days,
    run_backtest,
)
from gridload.pipeline import jobs
from gridload.pipeline.db import connect
from tests import synthetic

FIRST = date(2025, 1, 1)
LAST = date(2025, 4, 30)


@pytest.fixture(scope="module")
def result() -> BacktestResult:
    load = synthetic.history(FIRST, LAST)
    tso = synthetic.history(FIRST, LAST, seed=11)
    return run_backtest(load, tso, date(2025, 5, 1), days=8, training_start=date(2025, 1, 15))


def test_report_json_is_deterministic_and_rounded(result: BacktestResult) -> None:
    text = report.to_json(result)
    assert text == report.to_json(result)
    data = json.loads(text)
    assert data["first_day"] == "2025-04-24"
    assert data["skipped_days"] == ["2025-05-01"]
    overall = [m for m in data["metrics"] if m["scope"] == "overall"]
    assert {m["model"] for m in overall} == {"lightgbm", "baseline_week", "tso"}
    assert all(m["n"] == 7 * 24 for m in overall)


def test_report_markdown_lists_all_sections(result: BacktestResult) -> None:
    text = report.to_markdown(result)
    for heading in ("## Overall", "## By day type (MAPE)", "## By local hour (MAPE)", "## Notes"):
        assert heading in text
    assert "| LightGBM model |" in text
    assert "| Hours |" in text
    assert "hours that also have a SMARD forecast" in text
    assert "both 02:00 hours" in text
    assert "| 23:00 |" in text
    assert "not scored: 1" in text
    assert chr(0x2013) not in text
    assert chr(0x2014) not in text


def test_report_markdown_without_metrics() -> None:
    empty = BacktestResult(date(2025, 1, 1), date(2025, 1, 2), {"retrain_every": 7, "seed": 42})
    assert "No hours" in report.to_markdown(empty)


def test_report_marks_missing_day_types(result: BacktestResult) -> None:
    partial = BacktestResult(
        result.first_day,
        result.last_day,
        result.config,
        metrics=[m for m in result.metrics if m.scope_value not in {"saturday", "5"}],
    )
    text = report.to_markdown(partial)
    assert "| Saturdays | n/a" in text
    assert "| 05:00 | n/a" in text


def test_rows_csv(tmp_path: Path, result: BacktestResult) -> None:
    path = tmp_path / "sub" / "rows.csv"
    report.write_rows(result, path)
    lines = path.read_text().splitlines()
    assert lines[0].startswith("delivery_day,target_ts")
    assert len(lines) == 1 + len(result.rows)
    assert lines[0].split(",")[3] == "fold"
    assert lines[1].startswith("2025-04-24,2025-04-23T22:00:00+00:00,0,0,workday")


def _settings_with_warehouse(tmp_path: Path, first: date, last: date) -> Settings:
    settings = Settings(data_dir=tmp_path)
    source = synthetic.warehouse(first, last)
    escaped = str(settings.warehouse_path).replace("'", "''")
    source.execute(f"ATTACH '{escaped}' AS target")
    source.execute("COPY FROM DATABASE memory TO target")
    source.execute("DETACH target")
    source.close()
    return settings


def test_post_ingest_issues_forecast_and_backtest(tmp_path: Path) -> None:
    settings = _settings_with_warehouse(tmp_path, FIRST, LAST)
    con = duckdb.connect(str(settings.warehouse_path))
    ticks: list[int] = []
    try:
        now = datetime(2025, 4, 29, 12, 30, tzinfo=tz.BERLIN)
        jobs.post_ingest_steps(con, settings, lambda: ticks.append(1), now=now)
        runs = con.execute(
            "SELECT model, delivery_day, details FROM forecast_runs ORDER BY model"
        ).fetchall()
        assert [r[:2] for r in runs] == [
            ("baseline_week", date(2025, 4, 30)),
            ("lightgbm", date(2025, 4, 30)),
        ]
        assert json.loads(runs[1][2])["degraded"] is False
        assert json.loads(runs[1][2])["degraded_checks"] == []
        assert con.execute("SELECT count(*) FROM backtest_runs").fetchone() == (1,)
        assert len(ticks) > 1
    finally:
        con.close()


def test_forecast_waits_for_data_and_is_degraded_late(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.INFO)
    settings = _settings_with_warehouse(tmp_path, FIRST, LAST)
    con = duckdb.connect(str(settings.warehouse_path))
    try:
        con.execute(
            "INSERT INTO backtest_runs VALUES ('b', ?, ?, ?, '{}')",
            [datetime(2025, 5, 1, tzinfo=UTC), FIRST, LAST],
        )
        con.execute(
            "INSERT INTO backtest_metrics VALUES ('b', 'lightgbm', 'overall', 'all', 1, 1, 1)"
        )
        # Data ends at 2025-05-01 00:00: the hour before the 10:00 cutoff is missing.
        jobs.post_ingest_steps(con, settings, now=datetime(2025, 5, 1, 13, tzinfo=tz.BERLIN))
        assert con.execute("SELECT count(*) FROM forecast_runs").fetchone() == (0,)
        assert "waits for data" in caplog.text
        jobs.post_ingest_steps(con, settings, now=datetime(2025, 5, 1, 20, tzinfo=tz.BERLIN))
        details = con.execute(
            "SELECT details FROM forecast_runs WHERE model = 'lightgbm'"
        ).fetchone()
        assert details is not None
        assert json.loads(details[0])["degraded"] is True
        assert json.loads(details[0])["degraded_checks"] == ["cutoff_hour_missing", "lag_1d"]
        assert "(degraded: cutoff_hour_missing, lag_1d)" in caplog.text
        # Ten hours without load: the newest value is too old, so the baseline is served.
        assert "; LightGBM not used, baseline served (missing: last_value)" in caplog.text
    finally:
        con.close()


def test_failing_steps_are_isolated(
    tmp_path: Path, caplog: pytest.LogCaptureFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings = _settings_with_warehouse(tmp_path, FIRST, LAST)

    def boom(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("model crashed")

    monkeypatch.setattr(service, "issue_forecast", boom)
    monkeypatch.setattr(service, "run_and_store_backtest", boom)
    with connect(settings.warehouse_path) as con:
        report = jobs.post_ingest_steps(
            con, settings, now=datetime(2025, 4, 29, 13, tzinfo=tz.BERLIN)
        )
    assert report.failed == ["forecast", "backtest"]
    assert report.warnings == []
    assert "forecast step failed" in caplog.text
    assert "backtest step failed" in caplog.text


def test_short_history_skips_the_forecast(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    settings = _settings_with_warehouse(tmp_path, FIRST, date(2025, 1, 10))
    with connect(settings.warehouse_path) as con:
        steps = jobs.post_ingest_steps(
            con, settings, now=datetime(2025, 1, 10, 13, tzinfo=tz.BERLIN)
        )
        assert con.execute("SELECT count(*) FROM forecast_runs").fetchone() == (0,)
    message = "forecast for 2025-01-11 skipped: not enough training history"
    assert steps.warnings == [message, jobs.BACKTEST_SKIPPED]
    assert steps.failed == []
    assert message in caplog.text


def test_post_ingest_with_empty_warehouse(tmp_path: Path) -> None:
    with connect(tmp_path / "w.duckdb") as con:
        jobs.post_ingest_steps(
            con, Settings(data_dir=tmp_path), now=datetime(2025, 5, 1, 13, tzinfo=UTC)
        )
        assert con.execute("SELECT count(*) FROM backtest_runs").fetchone() == (0,)


def test_backtest_job_and_cli(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    settings = _settings_with_warehouse(tmp_path, FIRST, LAST)
    assert jobs.backtest(settings, days=3) == "error: --days must be at least 7"
    summary = jobs.backtest(settings, days=7)
    assert summary.startswith("backtest 2025-04-24 to 2025-04-30")
    assert settings.serving_path.exists()

    monkeypatch.setenv("GRIDLOAD_DATA_DIR", str(tmp_path))
    assert cli.main(["backtest", "--days", "7"]) == 0
    assert cli.main(["backtest", "--days", "2"]) == 2
    assert "--days must be at least 7, got 2" in capsys.readouterr().err


@pytest.mark.parametrize("days", [MAX_BACKTEST_DAYS + 1, 10**9, 99999999999])
def test_backtest_cli_rejects_long_window_before_writing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], days: int
) -> None:
    monkeypatch.setenv("GRIDLOAD_DATA_DIR", str(tmp_path))
    assert cli.main(["backtest", "--days", str(days)]) == 2
    assert f"--days must be at most {MAX_BACKTEST_DAYS}, got {days}" in capsys.readouterr().err
    assert list(tmp_path.iterdir()) == []
    assert jobs.backtest(Settings(data_dir=tmp_path), days=days) == (
        f"error: --days must be at most {MAX_BACKTEST_DAYS}"
    )
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize("days", [10**9, 99999999999])
def test_backtest_cli_rejects_overflowing_window_on_data(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], days: int
) -> None:
    settings = _settings_with_warehouse(tmp_path, FIRST, LAST)
    monkeypatch.setenv("GRIDLOAD_DATA_DIR", str(tmp_path))
    assert cli.main(["backtest", "--days", str(days)]) == 2
    assert f"--days must be at most {MAX_BACKTEST_DAYS}, got {days}" in capsys.readouterr().err
    assert jobs.backtest(settings, days=days).startswith("error: --days must be at most")
    assert not settings.serving_path.exists()
    with connect(settings.warehouse_path) as con:
        assert con.execute("SELECT count(*) FROM backtest_runs").fetchone() == (0,)


def test_backtest_days_bounds() -> None:
    assert check_backtest_days(MIN_BACKTEST_DAYS) == MIN_BACKTEST_DAYS
    assert check_backtest_days(MAX_BACKTEST_DAYS) == MAX_BACKTEST_DAYS
    # the longest window still leaves the date arithmetic in range for a recent last day
    assert date(2100, 1, 1) - timedelta(days=MAX_BACKTEST_DAYS - 1) > date.min
    for days in (MIN_BACKTEST_DAYS - 1, MAX_BACKTEST_DAYS + 1):
        with pytest.raises(ValueError, match=f"got {days}$"):
            check_backtest_days(days)


def test_backtest_job_without_data(tmp_path: Path) -> None:
    assert (
        jobs.backtest(Settings(data_dir=tmp_path), days=7) == "error: no complete day of load data"
    )


def test_short_history_backtest_scores_fewer_days() -> None:
    load = synthetic.history(FIRST, date(2025, 2, 20))
    result = run_backtest(load, load, date(2025, 2, 20), days=365, training_start=date(2025, 1, 15))
    assert result.first_day == date(2025, 2, 12)
    too_short = run_backtest(
        load, load, date(2025, 2, 1), days=365, training_start=date(2025, 1, 15)
    )
    assert too_short.rows == []
    assert too_short.metrics == []


def test_backtest_without_metrics_is_stored(tmp_path: Path) -> None:
    settings = _settings_with_warehouse(tmp_path, FIRST, date(2025, 2, 5))
    with connect(settings.warehouse_path) as con:
        assert service.run_and_store_backtest(con) is None
        assert con.execute("SELECT count(*) FROM backtest_runs").fetchone() == (0,)
        assert con.execute("SELECT count(*) FROM backtest_errors").fetchone() == (0,)


def test_forecast_with_no_baseline_values(tmp_path: Path) -> None:
    con = synthetic.warehouse(FIRST, date(2025, 3, 20))
    # Data stops on 2025-03-01: both runs are stored, so the day counts as issued, but
    # neither has values. The baseline has no week-old hours, and LightGBM is not used
    # because its lags and means are missing, which training never had.
    con.execute("DELETE FROM observations WHERE ts_utc >= ?", [tz.local_midnight(date(2025, 3, 1))])
    assert service.issue_forecast(con, date(2025, 3, 9)) is not None
    counts = con.execute(
        "SELECT r.model, count(f.run_id) FROM forecast_runs r LEFT JOIN forecasts f USING (run_id) "
        "GROUP BY 1 ORDER BY 1"
    ).fetchall()
    assert counts == [("baseline_week", 0), ("lightgbm", 0)]
    assert service.due_delivery_day(con, datetime(2025, 3, 8, 12, 5, tzinfo=UTC)) is None


def test_forecast_on_empty_history_is_skipped() -> None:
    con = synthetic.warehouse(FIRST, FIRST)
    con.execute("DELETE FROM observations")
    assert service.issue_forecast(con, date(2025, 3, 9)) is None


def test_issue_forecast_ignores_data_unknown_at_the_origin() -> None:
    day = date(2025, 4, 20)
    clean = synthetic.warehouse(FIRST, LAST)
    leaked = synthetic.warehouse(FIRST, LAST)
    leaked.execute(
        "UPDATE observations SET value = value * 10 + 999 WHERE ts_utc >= ?", [cal.cutoff_for(day)]
    )
    values = []
    for con in (clean, leaked):
        service.issue_forecast(con, day)
        values.append(
            con.execute(
                "SELECT r.model, f.target_ts_utc, f.value FROM forecasts f "
                "JOIN forecast_runs r USING (run_id) ORDER BY 1, 2"
            ).fetchall()
        )
    assert values[0] == values[1]
    assert len(values[0]) == 48


def test_zero_metric_backtest_counts_as_stale(tmp_path: Path) -> None:
    settings = _settings_with_warehouse(tmp_path, FIRST, LAST)
    with connect(settings.warehouse_path) as con:
        con.execute(
            "INSERT INTO backtest_runs VALUES ('empty', ?, ?, ?, '{}')",
            [datetime(2025, 5, 1, tzinfo=UTC), FIRST, LAST],
        )
        assert service.backtest_is_stale(con, datetime(2025, 5, 2, tzinfo=UTC))


def test_post_ingest_with_too_little_history_for_backtest(tmp_path: Path) -> None:
    settings = _settings_with_warehouse(tmp_path, FIRST, FIRST)
    with connect(settings.warehouse_path) as con:
        con.execute("DELETE FROM observations WHERE ts_utc = ?", [tz.local_midnight(FIRST)])
        jobs.post_ingest_steps(con, settings, now=datetime(2025, 1, 1, 13, tzinfo=tz.BERLIN))
        assert con.execute("SELECT count(*) FROM backtest_runs").fetchone() == (0,)
        assert con.execute("SELECT count(*) FROM forecast_runs").fetchone() == (0,)


def test_no_forecast_before_noon(tmp_path: Path) -> None:
    settings = _settings_with_warehouse(tmp_path, FIRST, LAST)
    with connect(settings.warehouse_path) as con:
        jobs.post_ingest_steps(con, settings, now=datetime(2025, 4, 29, 11, 59, tzinfo=tz.BERLIN))
        assert con.execute("SELECT count(*) FROM forecast_runs").fetchone() == (0,)


def test_report_without_smard_forecast(result: BacktestResult) -> None:
    no_tso = BacktestResult(
        result.first_day,
        result.last_day,
        result.config,
        metrics=[m for m in result.metrics if m.model != "tso" and m.scope != "overall_tso_hours"],
    )
    text = report.to_markdown(no_tso)
    assert "SMARD grid load forecast |" not in text.split("## By day type")[0]
    assert "hours that also have a SMARD forecast" not in text


def test_degraded_forecast_needs_recent_data(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    settings = _settings_with_warehouse(tmp_path, FIRST, LAST)
    with connect(settings.warehouse_path) as con:
        report = jobs.post_ingest_steps(
            con, settings, now=datetime(2025, 6, 15, 20, 30, tzinfo=tz.BERLIN)
        )
        assert con.execute("SELECT count(*) FROM forecast_runs").fetchone() == (0,)
    message = "forecast for 2025-06-16 skipped: no load value in the 24 hours before the cutoff"
    assert report.warnings == [message]
    assert report.failed == []
    assert message in caplog.text


def test_backtest_is_attempted_at_most_once_a_day(tmp_path: Path) -> None:
    settings = _settings_with_warehouse(tmp_path, FIRST, date(2025, 2, 5))
    with connect(settings.warehouse_path) as con:
        for hour in (13, 14, 15):
            jobs.post_ingest_steps(con, settings, now=datetime(2025, 2, 6, hour, tzinfo=tz.BERLIN))
        assert con.execute("SELECT count(*) FROM backtest_runs").fetchone() == (0,)
    attempt = json.loads((tmp_path / "backtest_attempt.json").read_text())
    assert attempt["attempted_at"] == "2025-02-06T12:00:00+00:00"
    assert jobs._backtest_due(
        tmp_path / "backtest_attempt.json", datetime(2025, 2, 7, 12, 0, tzinfo=UTC)
    )
    assert not jobs._backtest_due(
        tmp_path / "backtest_attempt.json", datetime(2025, 2, 7, 11, 59, tzinfo=UTC)
    )


def test_backtest_attempt_file_problems_mean_due(tmp_path: Path) -> None:
    path = tmp_path / "attempt.json"
    now = datetime(2025, 2, 7, tzinfo=UTC)
    assert jobs._backtest_due(path, now)
    path.write_text("not json")
    assert jobs._backtest_due(path, now)
    path.write_text('{"attempted_at": "2025-02-07T00:00:00"}')
    assert jobs._backtest_due(path, now)


def test_hollowed_week_marks_the_forecast_degraded(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.INFO)
    settings = _settings_with_warehouse(tmp_path, FIRST, LAST)
    con = duckdb.connect(str(settings.warehouse_path))
    try:
        # 40 hours vanish a week before the delivery day; the cutoff hour is present.
        con.execute(
            "DELETE FROM observations WHERE series_key = 'load' AND ts_utc >= ? AND ts_utc < ?",
            [
                datetime(2025, 4, 23, tzinfo=tz.BERLIN),
                datetime(2025, 4, 24, 16, tzinfo=tz.BERLIN),
            ],
        )
        jobs.post_ingest_steps(con, settings, now=datetime(2025, 4, 29, 12, 30, tzinfo=tz.BERLIN))
        details = con.execute(
            "SELECT details FROM forecast_runs WHERE model = 'lightgbm'"
        ).fetchone()
        assert details is not None
        stored = json.loads(details[0])
        assert stored["degraded"] is True
        assert stored["degraded_checks"] == ["lag_7d", "coverage_168h"]
        assert "(degraded: lag_7d, coverage_168h)" in caplog.text
    finally:
        con.close()


def test_feature_gaps_name_each_failing_check() -> None:
    load = synthetic.history(FIRST, LAST)
    day = date(2025, 4, 30)
    cutoff = cal.cutoff_for(day)
    assert features.feature_gaps(load, day) == []

    def without(hours_before: range) -> features.History:
        drop = {int((cutoff - timedelta(hours=h)).timestamp() * 1000) for h in hours_before}
        keep = np.array([int(t) not in drop for t in load.ts])
        return features.History(load.ts[keep], load.values[keep])

    # The 13 hours before the cutoff: under half of the last 24 hours remain, and
    # the lags from the origin day and the day before it have holes.
    assert features.feature_gaps(without(range(1, 14)), day) == ["lag_1d", "lag_2d", "mean_24h"]
    # 20 hours earlier in the week: the coverage check fails and lag_2d has holes.
    assert features.feature_gaps(without(range(30, 50)), day) == ["lag_2d", "coverage_168h"]
    # Most of the week is gone: every check except lag_14d fails.
    assert features.feature_gaps(without(range(1, 160)), day) == [
        "lag_1d",
        "lag_2d",
        "lag_7d",
        "mean_24h",
        "mean_168h",
        "coverage_168h",
    ]


@pytest.mark.parametrize(
    "day",
    [date(2025, 3, 30), date(2025, 3, 31), date(2025, 4, 6), date(2025, 10, 26), date(2025, 11, 2)],
)
def test_complete_history_is_not_degraded_around_clock_changes(day: date) -> None:
    load = synthetic.history(date(2025, 2, 1), date(2025, 11, 30))
    assert service.degraded_checks(load, day, cutoff_hour_missing=False) == []


def test_recent_gap_of_sixteen_hours_marks_the_forecast_degraded() -> None:
    """A gap the window checks tolerate still removes lags the model uses."""
    load = synthetic.history(FIRST, LAST)
    day = date(2025, 4, 30)
    origin_day = day - timedelta(days=1)
    # 16 hours missing on the day before the origin day (the lag_2d source day).
    start = datetime(origin_day.year, origin_day.month, origin_day.day - 1, 4, tzinfo=tz.BERLIN)
    drop = {int((start + timedelta(hours=h)).timestamp() * 1000) for h in range(16)}
    keep = np.array([int(t) not in drop for t in load.ts])
    gappy = features.History(load.ts[keep], load.values[keep])
    assert "lag_2d" in features.feature_gaps(gappy, day)
    assert "coverage_168h" not in features.feature_gaps(gappy, day)


def test_missing_lag_14d_is_reported() -> None:
    load = synthetic.history(FIRST, LAST)
    day = date(2025, 4, 30)
    source = cal.shift_local(tz.day_hours(day)[12], 14)
    keep = load.ts != int(source.timestamp() * 1000)
    assert features.feature_gaps(features.History(load.ts[keep], load.values[keep]), day) == [
        "lag_14d"
    ]
