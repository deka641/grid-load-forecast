import functools
import json
import os
import subprocess
import sys
from collections.abc import Callable
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path

import duckdb
import pytest
from fastapi.testclient import TestClient

from gridload import cli
from gridload import timezones as tz
from gridload.api.app import create_app
from gridload.config import Settings
from gridload.forecast import service
from gridload.pipeline import heartbeat, jobs
from gridload.pipeline.db import connect
from gridload.pipeline.ingest import Ingestor, RunResult
from gridload.series import BY_KEY, CATALOG
from gridload.sources.smard import chunk_end_ms
from tests.fake_smard import (
    FIXTURE_NOW,
    FakeSmard,
    advancing_clock,
    chunk_name,
    fixture_bytes,
    recorded_chunks,
)


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    return Settings(data_dir=tmp_path)


def pin_ingest_clock(monkeypatch: pytest.MonkeyPatch, clock: Callable[[], datetime]) -> None:
    """Make ``jobs.load`` ingest with ``clock`` instead of the wall clock."""
    monkeypatch.setattr(jobs, "Ingestor", functools.partial(Ingestor, clock=clock))


@pytest.fixture(autouse=True)
def _fixture_time(monkeypatch: pytest.MonkeyPatch) -> None:
    # Which recorded chunks count as open or recent depends on "now"; the clock
    # advances so that consecutive runs keep their order.
    pin_ingest_clock(monkeypatch, advancing_clock())


@pytest.fixture
def fake() -> FakeSmard:
    smard = FakeSmard()
    for series in CATALOG:
        smard.use_index(series, recorded_chunks(series))
    return smard


def test_load_publishes_snapshot_and_heartbeat(
    settings: Settings, fake: FakeSmard, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(heartbeat, "now_iso", FIXTURE_NOW.isoformat)
    calls: list[str] = []

    def post(
        _con: duckdb.DuckDBPyConnection, _s: Settings, _tick: Callable[[], None]
    ) -> jobs.StepReport:
        calls.append("post")
        return jobs.StepReport()

    result = jobs.load(
        settings,
        mode="backfill",
        keys=["load"],
        client_factory=lambda _s: fake.client(),
        post_ingest=post,
    )
    assert result.status == "ok"
    assert calls == ["post"]
    assert settings.serving_path.exists()
    beat = heartbeat.read(settings.heartbeat_path)
    assert beat is not None
    assert (beat.state, beat.last_status) == ("idle", "ok")
    assert beat.last_success is not None
    assert beat.last_success == FIXTURE_NOW.isoformat()
    # The run just succeeded, so the age of the newest load value decides health.
    newest = datetime(2026, 11, 20, 9, 45, tzinfo=UTC)
    assert heartbeat.is_healthy(beat, FIXTURE_NOW)
    # No forecast was issued; with one for the next day only the load age counts.
    with_forecast = replace(beat, newest_forecast_day="2026-11-21")
    assert heartbeat.is_healthy(with_forecast, newest + timedelta(hours=12))
    assert not heartbeat.is_healthy(with_forecast, newest + timedelta(hours=12, minutes=1))


def test_failed_load_keeps_previous_success(settings: Settings, fake: FakeSmard) -> None:
    jobs.load(settings, mode="backfill", keys=["load"], client_factory=lambda _s: fake.client())
    first = heartbeat.read(settings.heartbeat_path)
    assert first is not None
    fake.override(chunk_name(CATALOG[0], recorded_chunks(CATALOG[0])[-1]), b"")
    result = jobs.load(
        settings, mode="incremental", keys=["load"], client_factory=lambda _s: fake.client()
    )
    assert result.status == "failed"
    second = heartbeat.read(settings.heartbeat_path)
    assert second is not None
    assert second.last_success == first.last_success
    assert second.last_status == "failed"


def test_prices_can_be_switched_off(tmp_path: Path, fake: FakeSmard) -> None:
    settings = Settings(data_dir=tmp_path, include_prices=False)
    jobs.load(settings, mode="backfill", client_factory=lambda _s: fake.client())
    assert not any("/4169/" in path for path in fake.requests)
    con = duckdb.connect(str(settings.serving_path), read_only=True)
    try:
        prices = con.execute(
            "SELECT count(*) FROM observations WHERE series_key = 'price_day_ahead'"
        ).fetchone()
        assert prices == (0,)
    finally:
        con.close()


def test_malformed_responses_are_chunk_errors_and_the_run_still_publishes(
    settings: Settings, fake: FakeSmard
) -> None:
    # A deeply nested body in the newest grid load forecast chunk and an out of
    # range timestamp in the lignite index; both series come early in the catalogue.
    tso = BY_KEY["load_forecast_tso"]
    newest = recorded_chunks(tso)[-1]
    fake.override(chunk_name(tso, newest), b'{"series": ' + b"[" * 100_000 + b"]" * 100_000 + b"}")
    fake.use_index(BY_KEY["gen_lignite"], [99999999999999999999])

    result = jobs.load(settings, mode="backfill", client_factory=lambda _s: fake.client())

    # The broken chunk ended recently, so the run is failed by the recency rule.
    assert result.status == "failed"
    assert len(result.errors) == 2
    assert result.errors[0] == "load_forecast_tso: response is not valid JSON: RecursionError"
    assert result.errors[1].startswith(
        "gen_lignite: index: chunk timestamp 99999999999999999999 is out of range"
    )
    report = jobs.status(settings)
    assert [(e["series"], e["message"][:30]) for e in report["errors_last_run"]] == [
        ("load_forecast_tso", "response is not valid JSON: Re"),
        ("gen_lignite", "index: chunk timestamp 9999999"),
    ]
    con = duckdb.connect(str(settings.serving_path), read_only=True)
    try:
        loaded = dict(
            con.execute("SELECT series_key, count(*) FROM observations GROUP BY 1").fetchall()
        )
    finally:
        con.close()
    # Every later series is loaded and published; the earlier chunks of the
    # forecast series are kept.
    assert {s.key for s in CATALOG} - set(loaded) == {"gen_lignite"}
    assert loaded["gen_gas"] > 0
    assert loaded["price_day_ahead"] > 0
    assert loaded["load_forecast_tso"] > 0


def test_running_heartbeat_is_throttled(settings: Settings) -> None:
    beat = jobs._Beat(settings, interval=3600)
    beat()
    first = heartbeat.read(settings.heartbeat_path)
    assert first is not None
    beat()
    assert heartbeat.read(settings.heartbeat_path) == first


def test_status_before_and_after_load(settings: Settings, fake: FakeSmard) -> None:
    assert jobs.status(settings) == {"snapshot": str(settings.serving_path), "initialised": False}
    fake.override(chunk_name(CATALOG[0], recorded_chunks(CATALOG[0])[0]), b"")
    jobs.load(
        settings,
        mode="backfill",
        keys=["load"],
        refetch_weeks=2,
        client_factory=lambda _s: fake.client(),
    )
    report = jobs.status(settings)
    assert report["initialised"] is True
    # The broken chunk ended more than seven days ago, so the run is partial.
    assert report["runs"][0]["status"] == "partial"
    assert report["series"][0]["series"] == "load"
    assert report["errors_last_run"][0]["message"] == "empty response body"
    json.loads(jobs.dumps(report))


def test_status_works_while_the_warehouse_is_locked(settings: Settings, fake: FakeSmard) -> None:
    jobs.load(settings, mode="backfill", keys=["load"], client_factory=lambda _s: fake.client())
    with connect(settings.warehouse_path):
        assert jobs.status(settings)["initialised"] is True


def test_default_client_uses_settings(settings: Settings) -> None:
    client = jobs.default_client(settings)
    client.close()


# CLI ----------------------------------------------------------------------------------


def fake_load(calls: list[dict[str, object]], status: str = "ok"):  # type: ignore[no-untyped-def]
    def load(settings: Settings, **kwargs: object) -> RunResult:
        calls.append(kwargs)
        result = RunResult(run_id="r1", mode=str(kwargs["mode"]), status=status)
        if status != "ok":
            result.errors.append("load: boom")
        return result

    return load


def test_cli_prints_errors_and_warnings_apart(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    def load(settings: Settings, **kwargs: object) -> RunResult:
        result = RunResult(run_id="r1", mode="incremental", status="partial")
        result.errors.append("step failed: forecast")
        result.warnings.append("price_day_ahead: source gap: 96 quarter hours missing")
        return result

    monkeypatch.setattr(jobs, "load", load)
    assert cli.main(["run"]) == 0
    captured = capsys.readouterr()
    assert "1 errors, 1 warnings" in captured.out
    assert captured.err.splitlines() == [
        "  error: step failed: forecast",
        "  warning: price_day_ahead: source gap: 96 quarter hours missing",
    ]


def test_cli_help_states_the_backtest_day_limits(capsys: pytest.CaptureFixture[str]) -> None:
    from gridload.forecast.backtest import MAX_BACKTEST_DAYS, MIN_BACKTEST_DAYS  # noqa: PLC0415

    with pytest.raises(SystemExit):
        cli.main(["backtest", "--help"])
    out = " ".join(capsys.readouterr().out.split())
    assert f"evaluation days, {MIN_BACKTEST_DAYS} to {MAX_BACKTEST_DAYS} (default 365)" in out


def test_cli_help_has_no_markup(capsys: pytest.CaptureFixture[str]) -> None:
    with pytest.raises(SystemExit):
        cli.main(["--help"])
    out = capsys.readouterr().out
    assert "``" not in out
    assert "refresh a stale backtest" in " ".join(out.split())


def test_cli_requires_a_command(capsys: pytest.CaptureFixture[str]) -> None:
    with pytest.raises(SystemExit) as exc:
        cli.main([])
    assert exc.value.code == 2
    assert "required" in capsys.readouterr().err


def test_cli_version(capsys: pytest.CaptureFixture[str]) -> None:
    with pytest.raises(SystemExit):
        cli.main(["--version"])
    assert "gridload" in capsys.readouterr().out


def test_cli_backfill_arguments(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    calls: list[dict[str, object]] = []
    monkeypatch.setattr(jobs, "load", fake_load(calls))
    assert cli.main(["backfill", "--since", "2024-01-01", "--series", "load", "gen_solar"]) == 0
    assert calls[0]["mode"] == "backfill"
    assert calls[0]["keys"] == ["load", "gen_solar"]
    assert str(calls[0]["since"]) == "2024-01-01 00:00:00+00:00"
    assert "run r1 ok" in capsys.readouterr().out


def test_cli_rejects_bad_date(capsys: pytest.CaptureFixture[str]) -> None:
    with pytest.raises(SystemExit):
        cli.main(["backfill", "--since", "01.01.2024"])
    assert "expected YYYY-MM-DD" in capsys.readouterr().err


def test_cli_ingest_and_run(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    calls: list[dict[str, object]] = []
    monkeypatch.setattr(jobs, "load", fake_load(calls, status="failed"))
    assert cli.main(["ingest"]) == 1
    assert cli.main(["run"]) == 1
    assert calls[0] == {
        "mode": "incremental",
        "keys": None,
        "refetch_weeks": 4,
        "accept_withdrawals": False,
    }
    assert calls[1]["post_ingest"] is jobs.post_ingest_steps
    assert "error: load: boom" in capsys.readouterr().err


@pytest.mark.parametrize(("value", "fragment"), [("-3", "must not be negative"), ("x", "whole")])
def test_cli_rejects_bad_refetch_weeks(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], value: str, fragment: str
) -> None:
    calls: list[dict[str, object]] = []
    monkeypatch.setattr(jobs, "load", fake_load(calls))
    with pytest.raises(SystemExit) as exc:
        cli.main(["ingest", "--refetch-weeks", value])
    assert exc.value.code == 2
    assert fragment in capsys.readouterr().err
    assert calls == []
    assert cli.main(["ingest", "--refetch-weeks", "0"]) == 0
    assert calls[0]["refetch_weeks"] == 0


def test_cli_status_and_healthcheck(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GRIDLOAD_DATA_DIR", str(tmp_path))
    assert cli.main(["status"]) == 0
    assert json.loads(capsys.readouterr().out)["initialised"] is False
    assert cli.main(["healthcheck"]) == 1
    heartbeat.write(
        tmp_path / "heartbeat.json", heartbeat.Heartbeat("running", heartbeat.now_iso())
    )
    assert cli.main(["healthcheck"]) == 0


def test_post_ingest_steps_without_data_does_nothing(settings: Settings) -> None:
    with connect(settings.warehouse_path) as con:
        jobs.post_ingest_steps(con, settings)
        assert con.execute("SELECT count(*) FROM forecast_runs").fetchone() == (0,)


def test_cli_reports_value_errors(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GRIDLOAD_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("GRIDLOAD_INCLUDE_PRICES", "false")
    assert cli.main(["backfill", "--series", "price_day_ahead"]) == 2
    assert "prices are switched off" in capsys.readouterr().err


def test_cli_partial_run_exits_zero(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[dict[str, object]] = []
    monkeypatch.setattr(jobs, "load", fake_load(calls, status="partial"))
    assert cli.main(["ingest", "--refetch-weeks", "9999"]) == 0
    assert calls[0]["refetch_weeks"] == 9999


def test_prices_loaded_earlier_disappear_when_switched_off(tmp_path: Path, fake: FakeSmard) -> None:
    jobs.load(Settings(data_dir=tmp_path), mode="backfill", client_factory=lambda _s: fake.client())
    off = Settings(data_dir=tmp_path, include_prices=False)
    jobs.load(off, mode="incremental", client_factory=lambda _s: fake.client())
    con = duckdb.connect(str(off.serving_path), read_only=True)
    try:
        for table in ("observations", "hourly", "series", "load_log"):
            row = con.execute(
                f"SELECT count(*) FROM {table} WHERE series_key = 'price_day_ahead'"  # noqa: S608
            ).fetchone()
            assert row == (0,), table
        assert con.execute("SELECT count(*) FROM observations").fetchone() != (0,)
    finally:
        con.close()


def test_failure_after_ingest_marks_run_failed(settings: Settings, fake: FakeSmard) -> None:
    def broken(
        _con: duckdb.DuckDBPyConnection, _settings: Settings, _tick: Callable[[], None]
    ) -> jobs.StepReport:
        raise RuntimeError("forecast failed")

    with pytest.raises(RuntimeError, match="forecast failed"):
        jobs.load(
            settings,
            mode="backfill",
            keys=["load"],
            client_factory=lambda _s: fake.client(),
            post_ingest=broken,
        )
    with connect(settings.warehouse_path) as con:
        assert con.execute("SELECT status FROM load_runs").fetchall() == [("failed",)]
    beat = heartbeat.read(settings.heartbeat_path)
    assert beat is not None
    assert beat.last_status == "failed"


def test_cli_does_not_hide_unexpected_value_errors(monkeypatch: pytest.MonkeyPatch) -> None:
    def broken(_settings: Settings, **_kwargs: object) -> RunResult:
        raise ValueError("bug deep in the pipeline")

    monkeypatch.setattr(jobs, "load", broken)
    with pytest.raises(ValueError, match="bug deep"):
        cli.main(["ingest"])


def test_heartbeat_records_newest_load_value(settings: Settings, fake: FakeSmard) -> None:
    jobs.load(settings, mode="backfill", keys=["load"], client_factory=lambda _s: fake.client())
    beat = heartbeat.read(settings.heartbeat_path)
    assert beat is not None
    assert beat.newest_load == "2026-11-20T09:45:00+00:00"


def test_heartbeat_records_newest_forecast_day(settings: Settings, fake: FakeSmard) -> None:
    def issue(
        con: duckdb.DuckDBPyConnection, _s: Settings, _tick: Callable[[], None]
    ) -> jobs.StepReport:
        # A later baseline run does not count: /status reports the newest LightGBM run.
        rows = [("a", "lightgbm", "2026-11-21"), ("b", "baseline_week", "2026-11-22")]
        for run_id, model, day in rows:
            con.execute(
                "INSERT INTO forecast_runs VALUES (?, ?, ?, ?, ?, '{}')",
                [run_id, model, FIXTURE_NOW, day, FIXTURE_NOW],
            )
        return jobs.StepReport()

    jobs.load(
        settings,
        mode="backfill",
        keys=["load"],
        client_factory=lambda _s: fake.client(),
        post_ingest=issue,
    )
    first = heartbeat.read(settings.heartbeat_path)
    assert first is not None
    assert first.newest_forecast_day == "2026-11-21"
    # A failed run keeps the recorded day, through the running beats and the end.
    fake.override(chunk_name(CATALOG[0], recorded_chunks(CATALOG[0])[-1]), b"")
    result = jobs.load(
        settings, mode="incremental", keys=["load"], client_factory=lambda _s: fake.client()
    )
    assert result.status == "failed"
    second = heartbeat.read(settings.heartbeat_path)
    assert second is not None
    assert second.newest_forecast_day == "2026-11-21"


def test_failed_follow_up_step_makes_the_run_partial(settings: Settings, fake: FakeSmard) -> None:
    result = jobs.load(
        settings,
        mode="backfill",
        keys=["load"],
        client_factory=lambda _s: fake.client(),
        post_ingest=lambda _con, _s, _tick: jobs.StepReport(failed=["backtest"]),
    )
    assert result.status == "partial"
    assert result.errors == ["step failed: backtest"]
    with connect(settings.warehouse_path) as con:
        assert con.execute("SELECT status FROM load_runs").fetchall() == [("partial",)]
    # The failed step is in the published snapshot, as an error without a series.
    report = jobs.status(settings)
    assert report["errors_last_run"] == [
        {"series": None, "chunk": None, "message": "step failed: backtest"}
    ]
    assert report["warnings_last_run"] == []


def test_source_gap_is_a_warning_and_a_failed_step_an_error(
    settings: Settings, fake: FakeSmard, monkeypatch: pytest.MonkeyPatch
) -> None:
    load = BY_KEY["load"]
    week = recorded_chunks(load)[-2]
    name = chunk_name(load, week)
    data = json.loads(fixture_bytes(name))
    for point in data["series"][-4:]:
        point[1] = None
    fake.use_index(load, [week, recorded_chunks(load)[-1]])
    fake.override(name, json.dumps(data).encode())
    # The week with the gap ended two days ago.
    ended = datetime.fromtimestamp(chunk_end_ms(week) / 1000, UTC)
    pin_ingest_clock(monkeypatch, advancing_clock(ended + timedelta(days=2)))

    def run(failed: list[str]) -> RunResult:
        return jobs.load(
            settings,
            mode="incremental",
            keys=["load"],
            client_factory=lambda _s: fake.client(),
            post_ingest=lambda _con, _s, _tick: jobs.StepReport(failed=failed),
        )

    only_gap = run([])
    assert (only_gap.status, only_gap.errors, len(only_gap.warnings)) == ("ok", [], 1)
    report = jobs.status(settings)
    assert report["errors_last_run"] == []
    assert report["warnings_last_run"][0]["message"].startswith("source gap: 4 quarter hours")

    with_failure = run(["forecast"])
    assert with_failure.status == "partial"
    assert with_failure.errors == ["step failed: forecast"]
    report = jobs.status(settings)
    assert [e["message"] for e in report["errors_last_run"]] == ["step failed: forecast"]
    assert len(report["warnings_last_run"]) == 1


def test_failed_step_after_a_partial_ingest_keeps_partial(
    settings: Settings, fake: FakeSmard
) -> None:
    fake.override(chunk_name(CATALOG[0], recorded_chunks(CATALOG[0])[0]), b"")
    result = jobs.load(
        settings,
        mode="backfill",
        keys=["load"],
        refetch_weeks=2,
        client_factory=lambda _s: fake.client(),
        post_ingest=lambda _con, _s, _tick: jobs.StepReport(failed=["forecast"]),
    )
    assert result.status == "partial"
    assert result.errors[-1] == "step failed: forecast"


def test_run_finishes_after_the_follow_up_steps(
    settings: Settings, fake: FakeSmard, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: list[tuple[object, ...]] = []
    clock = advancing_clock()
    pin_ingest_clock(monkeypatch, clock)

    def steps(
        con: duckdb.DuckDBPyConnection, _settings: Settings, _tick: Callable[[], None]
    ) -> jobs.StepReport:
        row = con.execute("SELECT status, finished_at FROM load_runs").fetchone()
        assert row is not None
        seen.append((*row, clock()))
        return jobs.StepReport()

    result = jobs.load(
        settings,
        mode="backfill",
        keys=["load"],
        client_factory=lambda _s: fake.client(),
        post_ingest=steps,
    )
    assert result.status == "ok"
    assert seen[0][:2] == ("running", None)
    served = duckdb.connect(str(settings.serving_path), read_only=True)
    try:
        row = served.execute("SELECT status, finished_at FROM load_runs").fetchone()
    finally:
        served.close()
    assert row is not None
    assert row[0] == "ok"
    assert row[1] > seen[0][2]


def test_withdrawal_in_a_generation_series_keeps_the_pipeline_healthy(
    settings: Settings, fake: FakeSmard
) -> None:
    solar = next(s for s in CATALOG if s.key == "gen_solar")
    keys = ["load", "gen_solar"]
    jobs.load(settings, mode="backfill", keys=keys, client_factory=lambda _s: fake.client())
    first = heartbeat.read(settings.heartbeat_path)
    assert first is not None
    assert first.last_success is not None
    latest = recorded_chunks(solar)[-1]
    data = json.loads(fixture_bytes(chunk_name(solar, latest)))
    for point in data["series"][10:20]:
        point[1] = None
    fake.override(chunk_name(solar, latest), json.dumps(data).encode())
    result = jobs.load(
        settings, mode="incremental", keys=keys, client_factory=lambda _s: fake.client()
    )
    assert result.status == "partial"
    assert any(e.startswith("gen_solar: ") for e in result.errors)
    second = heartbeat.read(settings.heartbeat_path)
    assert second is not None
    assert second.last_status == "partial"
    assert second.last_success is not None
    assert second.last_success > first.last_success
    report = jobs.status(settings)
    assert report["runs"][0]["status"] == "partial"
    assert any(e["series"] == "gen_solar" for e in report["errors_last_run"])


def test_healthcheck_reads_the_heartbeat_file(settings: Settings) -> None:
    now = datetime.now(UTC)

    def beat(success_age: timedelta, data_age: timedelta) -> None:
        stamp = (now - success_age).isoformat()
        newest = (now - data_age).isoformat()
        heartbeat.write(
            settings.heartbeat_path, heartbeat.Heartbeat("idle", stamp, stamp, "ok", newest)
        )

    assert not jobs.healthcheck(settings)
    beat(timedelta(hours=1), timedelta(hours=1))
    assert jobs.healthcheck(settings)
    beat(timedelta(hours=27), timedelta(hours=1))
    assert not jobs.healthcheck(settings)
    beat(timedelta(hours=1), timedelta(hours=13))
    assert not jobs.healthcheck(settings)


def test_cli_healthcheck_does_not_import_the_pipeline_stack(tmp_path: Path) -> None:
    script = (
        "import sys\n"
        "from gridload import cli\n"
        "code = cli.main(['healthcheck'])\n"
        "heavy = ('gridload.pipeline.jobs', 'gridload.forecast', 'duckdb', 'numpy', 'polars',"
        " 'lightgbm', 'httpx2')\n"
        "print(code, sorted(m for m in sys.modules if m.split('.')[0] in heavy or m in heavy))\n"
    )
    env = {**os.environ, "GRIDLOAD_DATA_DIR": str(tmp_path)}
    done = subprocess.run(  # noqa: S603  # fixed interpreter and script
        [sys.executable, "-c", script], env=env, capture_output=True, text=True, check=True
    )
    assert done.stdout.strip() == "1 []"


def test_load_uses_the_wall_clock(
    settings: Settings, fake: FakeSmard, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(jobs, "Ingestor", Ingestor)
    load = next(s for s in CATALOG if s.key == "load")
    # Closed chunks only, so the run does not depend on how old the fixtures are.
    chunks = recorded_chunks(load)[:-1]
    assert len(chunks) > 1
    fake.use_index(load, chunks)
    before = datetime.now(UTC)
    result = jobs.load(
        settings, mode="backfill", keys=["load"], client_factory=lambda _s: fake.client()
    )
    after = datetime.now(UTC)
    assert result.status == "ok"
    run = jobs.status(settings)["runs"][0]
    assert before <= datetime.fromisoformat(run["started_at"]) <= after
    assert before <= datetime.fromisoformat(run["finished_at"]) <= after
    beat = heartbeat.read(settings.heartbeat_path)
    assert beat is not None
    assert beat.last_success is not None
    assert before <= datetime.fromisoformat(beat.last_success) <= after


def test_forecast_skipped_for_missing_load_is_a_run_warning(
    settings: Settings, fake: FakeSmard, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The recorded load ends on 20 Nov; at 20:30 on 22 Nov the forecast for 23 Nov is due
    # without the cutoff hour, and no load value of the 24 hours before the cutoff exists.
    monkeypatch.setattr(service, "backtest_is_stale", lambda _con, _now: False)
    now = datetime(2026, 11, 22, 20, 30, tzinfo=tz.BERLIN)
    result = jobs.load(
        settings,
        mode="backfill",
        keys=["load"],
        client_factory=lambda _s: fake.client(),
        post_ingest=lambda con, s, tick: jobs.post_ingest_steps(con, s, tick, now=now),
    )
    message = "forecast for 2026-11-23 skipped: no load value in the 24 hours before the cutoff"
    assert (result.status, result.errors, result.warnings) == ("ok", [], [message])
    with connect(settings.warehouse_path) as con:
        assert con.execute("SELECT status FROM load_runs").fetchall() == [("ok",)]
        assert con.execute("SELECT count(*) FROM forecast_runs").fetchone() == (0,)
    report = jobs.status(settings)
    assert report["runs"][0]["status"] == "ok"
    assert report["errors_last_run"] == []
    assert report["warnings_last_run"] == [{"series": None, "chunk": None, "message": message}]
    response = TestClient(create_app(settings)).get("/api/v1/status")
    assert response.status_code == 200
    run = response.json()["last_load_run"]
    assert (run["status"], run["errors"], run["warnings"]) == ("ok", 0, 1)
    assert run["issues"] == [{"level": "warning", "series": None, "message": message}]


def test_forecast_skipped_for_short_training_history_is_a_run_warning(
    settings: Settings, fake: FakeSmard, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Two weeks of load ending on 20 Nov: at 20:30 on 21 Nov the forecast for 22 Nov is
    # due as degraded (a load value lies in the 24 hours before the cutoff), but two
    # weeks are too short to train the model.
    monkeypatch.setattr(service, "backtest_is_stale", lambda _con, _now: False)
    load = BY_KEY["load"]
    fake.use_index(load, recorded_chunks(load)[-2:])
    now = datetime(2026, 11, 21, 20, 30, tzinfo=tz.BERLIN)
    result = jobs.load(
        settings,
        mode="backfill",
        keys=["load"],
        client_factory=lambda _s: fake.client(),
        post_ingest=lambda con, s, tick: jobs.post_ingest_steps(con, s, tick, now=now),
    )
    message = "forecast for 2026-11-22 skipped: not enough training history"
    assert (result.status, result.errors, result.warnings) == ("ok", [], [message])
    with connect(settings.warehouse_path) as con:
        assert con.execute("SELECT status FROM load_runs").fetchall() == [("ok",)]
        assert con.execute("SELECT count(*) FROM forecast_runs").fetchone() == (0,)
    report = jobs.status(settings)
    assert report["warnings_last_run"] == [{"series": None, "chunk": None, "message": message}]
    run = TestClient(create_app(settings)).get("/api/v1/status").json()["last_load_run"]
    assert (run["status"], run["errors"], run["warnings"]) == ("ok", 0, 1)
    assert run["issues"] == [{"level": "warning", "series": None, "message": message}]


def test_backtest_skipped_for_short_history_is_a_run_warning(
    settings: Settings, fake: FakeSmard
) -> None:
    # Two weeks of load are too short to score a day; before 12:00 no forecast is due.
    load = BY_KEY["load"]
    fake.use_index(load, recorded_chunks(load)[-2:])
    now = datetime(2026, 11, 22, 10, 30, tzinfo=tz.BERLIN)
    result = jobs.load(
        settings,
        mode="backfill",
        keys=["load"],
        client_factory=lambda _s: fake.client(),
        post_ingest=lambda con, s, tick: jobs.post_ingest_steps(con, s, tick, now=now),
    )
    message = "backtest skipped: not enough history to score"
    assert (result.status, result.errors, result.warnings) == ("ok", [], [message])
    with connect(settings.warehouse_path) as con:
        assert con.execute("SELECT status FROM load_runs").fetchall() == [("ok",)]
        assert con.execute("SELECT count(*) FROM backtest_runs").fetchone() == (0,)
    report = jobs.status(settings)
    assert report["runs"][0]["status"] == "ok"
    assert report["errors_last_run"] == []
    assert report["warnings_last_run"] == [{"series": None, "chunk": None, "message": message}]
    response = TestClient(create_app(settings)).get("/api/v1/status")
    assert response.status_code == 200
    run = response.json()["last_load_run"]
    assert (run["status"], run["errors"], run["warnings"]) == ("ok", 0, 1)
    assert run["issues"] == [{"level": "warning", "series": None, "message": message}]
