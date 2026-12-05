"""Contract test across components: forecast output, snapshot and API responses.

The API tests insert rows that follow the documented schema; this test checks
the real producers instead, so a renamed model, scope or column breaks here.
"""

import json
import re
from datetime import date
from pathlib import Path
from typing import Any

import numpy as np
from fastapi.testclient import TestClient

from gridload.api.app import create_app
from gridload.api.models import (
    BacktestErrorDistribution,
    BacktestMetrics,
    ForecastDay,
    ForecastRunInfo,
    LastForecast,
)
from gridload.config import Settings
from gridload.forecast import backtest, report, service
from gridload.forecast.features import History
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

    # The dashboard picks the backtest figures for the day type of the shown day by this value.
    assert body["day_type"] == "workday"
    for model in ("lightgbm", "baseline_week"):
        stored_types = {m["scope_value"] for m in data["metrics"][model]["day_type"]}
        assert body["day_type"] in stored_types
        assert stored_types <= {"workday", "saturday", "sunday_holiday"}
    schemas = _api_schemas(tmp_path / "schema")
    assert set(schemas["ForecastDay"]["properties"]) == set(ForecastDay.model_fields)
    day_type = schemas["ForecastDay"]["properties"]["day_type"]
    assert {"type": "null"} in day_type["anyOf"]
    assert {"enum": ["workday", "saturday", "sunday_holiday"], "type": "string"} in day_type[
        "anyOf"
    ]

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


def _api_schemas(tmp_path: Path) -> dict[str, Any]:
    """Component schemas of the API as served, checked against the committed openapi.json.

    The frontend types in web/src/api/schema.d.ts are generated from openapi.json;
    ``make openapi-check`` (part of ``make verify``) fails if openapi.json or
    schema.d.ts differ from what the API generates. A field checked here is
    therefore also a field of the frontend types.
    """
    served = json.loads(json.dumps(create_app(Settings(data_dir=tmp_path)).openapi()))
    committed = json.loads((ROOT / "openapi.json").read_text(encoding="utf-8"))
    assert served == committed, "openapi.json is out of date: run make openapi"
    schemas: dict[str, Any] = served["components"]["schemas"]
    return schemas


def test_api_schema_matches_the_backtest_models(tmp_path: Path) -> None:
    schemas = _api_schemas(tmp_path)
    for model in (BacktestErrorDistribution, BacktestMetrics):
        assert set(schemas[model.__name__]["properties"]) == set(model.model_fields)
    # Required and nullable: every response carries the field, null for an older run.
    metrics = schemas["BacktestMetrics"]
    assert "error_distribution" in metrics["required"]
    assert {"type": "null"} in metrics["properties"]["error_distribution"]["anyOf"]


def test_last_load_ts_reaches_the_frontend_in_the_format_it_reads(tmp_path: Path) -> None:
    """The degraded notice reads runs.lightgbm.last_load_ts as the start of an hour with the
    Berlin offset; the producer, the API models and the API schema (from which the frontend
    types are generated, see ``_api_schemas``) use that name."""
    con = synthetic.warehouse(date(2025, 1, 1), date(2025, 4, 30))
    assert service.issue_forecast(con, date(2025, 4, 30), degraded=True) is not None
    settings = Settings(data_dir=tmp_path)
    snapshot.publish(con, settings.serving_path)
    client = TestClient(create_app(settings))
    runs = client.get("/api/v1/forecasts", params={"delivery_day": "2025-04-30"}).json()["runs"]
    value = runs["lightgbm"]["last_load_ts"]
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:00:00\+0[12]:00", value), value
    assert client.get("/api/v1/status").json()["last_forecast"]["last_load_ts"] == value

    schemas = _api_schemas(tmp_path / "schema")
    for model in (ForecastRunInfo, LastForecast):
        assert set(schemas[model.__name__]["properties"]) == set(model.model_fields)
    notice = (ROOT / "web" / "src" / "lib" / "degraded.ts").read_text(encoding="utf-8")
    assert re.search(r"\brun\.last_load_ts\b", notice)


def test_degraded_notice_knows_every_check_the_pipeline_records() -> None:
    """The degraded notice names each failed check in plain words; a check name it does not
    know only gets a generic phrase. Every name the producer can record must appear in
    web/src/lib/degraded.ts as a string or an object key."""
    # Without any history every check fails, so this is the full set of names.
    empty = History(np.array([], dtype=np.int64), np.array([], dtype=np.float64))
    checks = service.degraded_checks(empty, date(2025, 4, 30), cutoff_hour_missing=True)
    assert len(checks) == len(set(checks)) == 8
    notice = (ROOT / "web" / "src" / "lib" / "degraded.ts").read_text(encoding="utf-8")
    strings = set(re.findall(r"""['"]([a-z0-9_]+)['"]""", notice))
    keys = set(re.findall(r"\b([a-z0-9_]+)\s*:", notice))
    assert set(checks) <= strings | keys, sorted(set(checks) - strings - keys)
