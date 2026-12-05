"""Contract test across components: forecast output, snapshot and API responses.

The API tests insert rows that follow the documented schema; this test checks
the real producers instead, so a renamed model, scope or column breaks here.
"""

import json
import re
from datetime import date
from pathlib import Path

from fastapi.testclient import TestClient

from gridload.api.app import create_app
from gridload.api.models import (
    BacktestErrorDistribution,
    BacktestMetrics,
    ForecastRunInfo,
    LastForecast,
)
from gridload.config import Settings
from gridload.forecast import backtest, report, service
from gridload.pipeline import snapshot
from tests import synthetic

ROOT = Path(__file__).resolve().parent.parent


def test_forecast_and_backtest_reach_the_api_unchanged(tmp_path: Path) -> None:
    con = synthetic.warehouse(date(2025, 1, 1), date(2025, 4, 30))
    assert service.issue_forecast(con, date(2025, 4, 30)) is not None
    result = service.run_and_store_backtest(con, days=7)
    assert result is not None
    settings = Settings(data_dir=tmp_path)
    snapshot.publish(con, settings.serving_path)

    client = TestClient(create_app(settings))
    forecast = client.get("/api/v1/forecasts", params={"delivery_day": "2025-04-30"})
    assert forecast.status_code == 200
    body = forecast.json()
    assert set(body["runs"]) == {"lightgbm", "baseline_week"}
    assert len(body["points"]) == 24
    assert all(p["lightgbm"] is not None and p["actual"] is not None for p in body["points"])
    assert body["points"][0]["ts"] == "2025-04-30T00:00:00+02:00"

    metrics = client.get("/api/v1/backtest/metrics")
    assert metrics.status_code == 200
    data = metrics.json()
    assert set(data["metrics"]) == {"lightgbm", "baseline_week", "tso"}
    for model in ("lightgbm", "baseline_week"):
        scopes = data["metrics"][model]
        assert {"overall", "hour", "day_type", "overall_tso_hours"} <= set(scopes)
        assert [s["scope_value"] for s in scopes["hour"]] == [str(h) for h in range(24)]
    overall = {m: data["metrics"][m]["overall"][0] for m in data["metrics"]}
    stored = {m.model: m for m in result.metrics if m.scope == "overall"}
    for model, row in overall.items():
        assert row["n"] == stored[model].n
        assert abs(row["mape"] - stored[model].mape) < 1e-9
    assert json.loads(json.dumps(data["config"]))["seed"] == 42

    # The error distribution is the one of the backtest report, unrounded.
    published = data["error_distribution"]
    summary = backtest.error_summary(result.rows)
    assert set(published) == set(summary) == {"lightgbm", "baseline_week", "tso"}
    for model, stats in summary.items():
        assert published[model] == {
            "bias_mwh": stats.bias,
            "p95_abs_error_mwh": stats.p95_abs,
            "max_abs_error_mwh": stats.max_abs,
            "hours_above_5_percent": stats.share_above_5_percent,
            "n": stats.n,
        }
        assert published[model]["n"] == stored[model].n
    # With the rounding of the report, the values are those of backtest.json.
    reported = json.loads(report.to_json(result))["error_distribution"]
    digits = {
        "bias_mwh": 1,
        "p95_abs_error_mwh": 1,
        "max_abs_error_mwh": 1,
        "hours_above_5_percent": 2,
        "n": 0,
    }
    rounded = {
        model: {key: round(value, digits[key]) for key, value in fields.items()}
        for model, fields in published.items()
    }
    assert rounded == reported


def _ts_fields(schema: str, name: str) -> set[str]:
    """Property names of one schema in the generated frontend types."""
    block = re.search(rf"^ {{8}}{name}: {{\n(.*?)^ {{8}}}};", schema, re.S | re.M)
    assert block is not None, name
    return set(re.findall(r"^ {12}(\w+)\??:", block.group(1), re.M))


def test_frontend_types_match_the_backtest_models() -> None:
    schema = (ROOT / "web" / "src" / "api" / "schema.d.ts").read_text(encoding="utf-8")
    for model in (BacktestErrorDistribution, BacktestMetrics):
        assert _ts_fields(schema, model.__name__) == set(model.model_fields)
    # Required and nullable: every response carries the field, null for an older run.
    assert re.search(r"^ {12}error_distribution:", schema, re.M)


def test_last_load_ts_reaches_the_frontend_in_the_format_it_reads(tmp_path: Path) -> None:
    """The degraded notice reads runs.lightgbm.last_load_ts as the start of an hour with the
    Berlin offset; the producer, the API models and the frontend types use that name."""
    con = synthetic.warehouse(date(2025, 1, 1), date(2025, 4, 30))
    assert service.issue_forecast(con, date(2025, 4, 30), degraded=True) is not None
    settings = Settings(data_dir=tmp_path)
    snapshot.publish(con, settings.serving_path)
    client = TestClient(create_app(settings))
    runs = client.get("/api/v1/forecasts", params={"delivery_day": "2025-04-30"}).json()["runs"]
    value = runs["lightgbm"]["last_load_ts"]
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:00:00\+0[12]:00", value), value
    assert client.get("/api/v1/status").json()["last_forecast"]["last_load_ts"] == value

    schema = (ROOT / "web" / "src" / "api" / "schema.d.ts").read_text(encoding="utf-8")
    for model in (ForecastRunInfo, LastForecast):
        assert _ts_fields(schema, model.__name__) == set(model.model_fields)
    notice = (ROOT / "web" / "src" / "lib" / "degraded.ts").read_text(encoding="utf-8")
    assert "run.last_load_ts" in notice
