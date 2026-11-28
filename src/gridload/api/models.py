"""Response models of the HTTP API.

Every timestamp is an ISO 8601 string with the Europe/Berlin offset of that
instant (``+01:00`` or ``+02:00``). Energy values are MWh per interval: per
quarter hour for quarter-hour data, per hour for hourly data and forecasts.
"""

from datetime import date, datetime
from enum import StrEnum
from typing import Any

from pydantic import BaseModel, Field


class Resolution(StrEnum):
    HOUR = "hour"
    QUARTERHOUR = "quarterhour"


class Health(BaseModel):
    """Liveness response."""

    status: str
    version: str


class ErrorResponse(BaseModel):
    """Error body for 404 and 503 responses."""

    detail: str


class SeriesInfo(BaseModel):
    key: str
    label: str
    unit: str
    category: str


class SeriesCatalog(BaseModel):
    series: list[SeriesInfo]


class Point(BaseModel):
    ts: datetime = Field(description="Start of the interval, Europe/Berlin offset")
    value: float


class SeriesValues(BaseModel):
    key: str
    label: str
    unit: str
    points: list[Point]


class Actuals(BaseModel):
    resolution: Resolution
    start: date = Field(description="First local day (Europe/Berlin), inclusive")
    end: date = Field(description="Last local day (Europe/Berlin), inclusive")
    series: list[SeriesValues]


class ForecastPoint(BaseModel):
    ts: datetime = Field(description="Start of the delivery hour, Europe/Berlin offset")
    lightgbm: float | None = Field(
        description=(
            "LightGBM forecast, MWh per hour; null where none is stored, and for every hour "
            "of a day whose lightgbm run has served_model baseline_week"
        )
    )
    baseline_week: float | None = Field(
        description=(
            "Baseline: load of the same local hour seven days earlier, MWh per hour; "
            "null where none is stored"
        )
    )
    tso: float | None = Field(
        description=(
            "Grid load forecast published by SMARD (filter 411), MWh per hour; "
            "null where SMARD publishes none"
        )
    )
    actual: float | None = Field(
        description=(
            "Actual grid load (filter 410), MWh per hour; null where SMARD has not "
            "published the complete hour"
        )
    )


DEGRADED = (
    "Whether the forecast was issued with incomplete inputs: true if any check in "
    "degraded_checks failed, false if all passed, null if the run was not assessed "
    "(baseline runs and runs stored before the checks existed)"
)
DEGRADED_CHECKS = (
    "Failed input checks of a degraded forecast: cutoff_hour_missing (the newest usable hour "
    "was missing at issue time), lag_1d, lag_2d, lag_7d, lag_14d (load of the same "
    "hour that many days earlier missing), mean_24h, mean_168h (mean load of the last "
    "24 or 168 hours not computable), coverage_168h (too few of the last 168 hours "
    "present); empty if none failed, null if the run was not assessed"
)

SERVED_MODEL = (
    "Which values are the forecast of the day: lightgbm, or baseline_week when LightGBM was "
    "not used because an input other than lag_1d was missing at issue time (LightGBM has "
    "learned missing values only for lag_1d and would read it as zero load). The lightgbm "
    "values of the day are then null. Null for baseline runs and runs stored before this "
    "was recorded"
)


ISSUED_AT = (
    "Forecast origin: 12:00 Europe/Berlin on the day before delivery. The forecast uses only "
    "data available at this time; it is not the time the forecast was computed (created_at)"
)
CREATED_AT = (
    "When the pipeline computed the forecast, on the day before delivery: the first run from "
    "12:00 on that finds the load up to 10:00 loaded, or the first run from 20:00 on if that "
    "hour is still missing and at least one load value falls in the 24 hours before 10:00 "
    "(scheduled runs start at minute 5 of each hour). The forecast reaches the API with the "
    "snapshot that run publishes afterwards"
)


class ForecastRunInfo(BaseModel):
    run_id: str
    issued_at: datetime = Field(description=ISSUED_AT)
    created_at: datetime = Field(description=CREATED_AT)
    degraded: bool | None = Field(default=None, description=DEGRADED)
    degraded_checks: list[str] | None = Field(default=None, description=DEGRADED_CHECKS)
    served_model: str | None = Field(default=None, description=SERVED_MODEL)


class ForecastDay(BaseModel):
    delivery_day: date = Field(description="Local delivery day (Europe/Berlin)")
    unit: str = Field(description="Unit of all values: energy per hour")
    runs: dict[str, ForecastRunInfo] = Field(
        description="Run used per forecast model (lightgbm, baseline_week); missing if none"
    )
    points: list[ForecastPoint] = Field(
        description="One point per delivery hour: 23, 24 or 25 on clock-change days"
    )


class ForecastDays(BaseModel):
    days: list[date] = Field(description="Delivery days with a forecast, newest first")
    limit: int


class BacktestMetric(BaseModel):
    scope_value: str
    mae: float = Field(description="Mean absolute error in MWh per hour")
    mape: float = Field(description="Mean absolute percentage error in percent")
    n: int = Field(description="Number of evaluated hours")


class BacktestErrorDistribution(BaseModel):
    """How the hourly error of one forecast is spread, on the hours of its overall metric."""

    bias_mwh: float = Field(
        description="Mean of forecast minus actual in MWh per hour; positive means the "
        "forecast is too high on average"
    )
    p95_abs_error_mwh: float = Field(
        description="95th percentile of the absolute error in MWh per hour (linear "
        "interpolation): 95 % of the scored hours miss by at most this much"
    )
    max_abs_error_mwh: float = Field(description="Largest absolute error in MWh per hour")
    hours_above_5_percent: float = Field(
        description="Share of the scored hours, in percent, whose absolute error is more "
        "than 5 % of the actual load"
    )
    n: int = Field(description="Number of evaluated hours")


class BacktestMetrics(BaseModel):
    run_id: str
    created_at: datetime
    first_day: date
    last_day: date
    config: dict[str, Any]
    metrics: dict[str, dict[str, list[BacktestMetric]]] = Field(
        description="Metrics by model, then by scope (overall, hour, day_type, overall_tso_hours)"
    )
    error_distribution: dict[str, BacktestErrorDistribution] | None = Field(
        description="Error distribution by model (lightgbm, baseline_week, tso), scored on "
        "the same hours as the model's overall metric; a model without scored hours or with "
        "a value that is not finite is missing. Null for a run stored before the distribution "
        "was recorded; the next backtest run fills it",
    )


class SeriesFreshness(BaseModel):
    key: str
    label: str
    last_ts: datetime | None = Field(description="Start of the newest quarter hour")
    age_seconds: float | None = Field(
        description="Seconds from the end of the newest quarter hour to now; "
        "negative for forecast series that extend into the future"
    )


class LoadRunInfo(BaseModel):
    run_id: str
    mode: str
    status: str
    started_at: datetime
    finished_at: datetime | None


class LastForecast(BaseModel):
    model: str
    delivery_day: date
    issued_at: datetime = Field(description=ISSUED_AT)
    degraded: bool | None = Field(default=None, description=DEGRADED)
    degraded_checks: list[str] | None = Field(default=None, description=DEGRADED_CHECKS)
    served_model: str | None = Field(default=None, description=SERVED_MODEL)


class Status(BaseModel):
    initialised: bool = Field(description="Whether a data snapshot is available")
    generated_at: datetime
    snapshot_created_at: datetime | None
    snapshot_error: str | None = Field(
        default=None,
        description="Why the newest snapshot file cannot be opened or read; null if it can",
    )
    schema_version: int | None
    series: list[SeriesFreshness]
    last_load_run: LoadRunInfo | None
    last_forecast: LastForecast | None
    attribution: str
    licence: str
    licence_url: str
    price_note: str
