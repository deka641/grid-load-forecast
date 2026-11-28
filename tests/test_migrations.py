"""Forward migration of a warehouse at schema version 1 and the documented way back."""

from datetime import UTC, date, datetime
from pathlib import Path

import duckdb
from fastapi.testclient import TestClient

from gridload.api.app import create_app
from gridload.config import Settings
from gridload.pipeline import snapshot
from gridload.pipeline.db import migrate, migrations


def _version_1(path: Path) -> None:
    """A warehouse as the code before schema version 2 left it, with one stored backtest."""
    con = duckdb.connect(str(path))
    con.execute("SET TimeZone = 'UTC'")
    con.execute(
        "CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL)"
    )
    version, sql = migrations()[0]
    assert version == 1
    con.execute(sql)
    con.execute("INSERT INTO schema_version VALUES (1, ?)", [datetime(2026, 11, 20, tzinfo=UTC)])
    con.execute(
        "INSERT INTO backtest_runs VALUES ('old', ?, ?, ?, '{}')",
        [datetime(2026, 11, 20, tzinfo=UTC), date(2025, 11, 20), date(2026, 11, 19)],
    )
    con.execute(
        "INSERT INTO backtest_metrics "
        "VALUES ('old', 'lightgbm', 'overall', 'all', 1611.5, 3.04, 8760)"
    )
    con.close()


def _tables(con: duckdb.DuckDBPyConnection) -> set[str]:
    return {r[0] for r in con.execute("SELECT table_name FROM duckdb_tables()").fetchall()}


def test_version_1_warehouse_migrates_and_keeps_its_backtest(tmp_path: Path) -> None:
    path = tmp_path / "warehouse.duckdb"
    _version_1(path)
    con = duckdb.connect(str(path))
    con.execute("SET TimeZone = 'UTC'")
    assert migrate(con) == 3
    assert "backtest_errors" in _tables(con)
    assert con.execute("SELECT count(*) FROM backtest_errors").fetchone() == (0,)
    assert con.execute("SELECT run_id, n FROM backtest_metrics").fetchall() == [("old", 8760)]

    settings = Settings(data_dir=tmp_path / "data")
    settings.data_dir.mkdir()
    snapshot.publish(con, settings.serving_path)
    con.close()
    body = TestClient(create_app(settings)).get("/api/v1/backtest/metrics").json()
    assert body["run_id"] == "old"
    assert body["error_distribution"] is None
    assert body["metrics"]["lightgbm"]["overall"][0]["mae"] == 1611.5


def test_way_back_to_version_1_and_forward_again(tmp_path: Path) -> None:
    path = tmp_path / "warehouse.duckdb"
    _version_1(path)
    con = duckdb.connect(str(path))
    migrate(con)
    con.execute(
        "INSERT INTO backtest_errors VALUES ('old', 'lightgbm', 34.8, 4134.0, 11309.7, 18.29, 8760)"
    )
    # The way back, as documented in docs/how-to/operate.md: version 3 first.
    _undo_version_3(con)
    con.execute("DROP TABLE backtest_errors")
    con.execute("DELETE FROM schema_version WHERE version = 2")
    assert "backtest_errors" not in _tables(con)
    assert con.execute("SELECT count(*) FROM backtest_metrics").fetchone() == (1,)
    assert migrate(con) == 3
    assert con.execute("SELECT count(*) FROM backtest_errors").fetchone() == (0,)
    con.close()


def _undo_version_3(con: duckdb.DuckDBPyConnection) -> None:
    """The way back from schema version 3, as documented in docs/how-to/operate.md."""
    con.execute("DELETE FROM load_log WHERE series_key IS NULL")
    con.execute("ALTER TABLE load_log ALTER COLUMN series_key SET NOT NULL")
    con.execute("DELETE FROM schema_version WHERE version = 3")


def _series_key_nullable(con: duckdb.DuckDBPyConnection) -> bool:
    row = con.execute(
        "SELECT is_nullable FROM information_schema.columns "
        "WHERE table_name = 'load_log' AND column_name = 'series_key'"
    ).fetchone()
    assert row is not None
    return bool(row[0] == "YES")


def _log_row(series_key: str | None) -> list[object]:
    return ["r1", series_key, None, "error", 0, "step failed: forecast", datetime.now(UTC)]


def test_version_3_allows_errors_of_the_run_and_the_way_back(tmp_path: Path) -> None:
    path = tmp_path / "warehouse.duckdb"
    _version_1(path)
    con = duckdb.connect(str(path))
    con.execute("SET TimeZone = 'UTC'")
    con.execute("INSERT INTO load_log VALUES (?, ?, ?, ?, ?, ?, ?)", _log_row("load"))
    assert migrate(con) == 3
    assert _series_key_nullable(con)
    con.execute("INSERT INTO load_log VALUES (?, ?, ?, ?, ?, ?, ?)", _log_row(None))

    _undo_version_3(con)
    assert not _series_key_nullable(con)
    assert con.execute("SELECT series_key FROM load_log").fetchall() == [("load",)]
    # The code before version 3 writes the same positional rows as before.
    con.execute("INSERT INTO load_log VALUES (?, ?, ?, ?, ?, ?, ?)", _log_row("load"))
    assert migrate(con) == 3
    assert _series_key_nullable(con)
    con.close()
