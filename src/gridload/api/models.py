"""Response models of the HTTP API.

Every timestamp is an ISO 8601 string with the Europe/Berlin offset of that
instant (``+01:00`` or ``+02:00``). Energy values are MWh per interval: per
quarter hour for quarter-hour data, per hour for hourly data and forecasts.
"""

from datetime import date, datetime
from enum import StrEnum
from typing import Any, Literal

from pydantic import BaseModel, Field

from gridload.forecast.calendar import DayType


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

LAST_LOAD_TS = (
    "Start of the newest hour of actual load (filter 410) the forecast could use: the newest "
    "hour that ended by the cutoff (10:00 Europe/Berlin on the day before delivery) and was "
    "loaded when the forecast was issued, Europe/Berlin offset. 09:00 on the day before "
    "delivery when the inputs were complete; an earlier hour means the load values after the "
    "end of that hour were missing. Null for baseline runs, runs stored before this was "
    "recorded, and runs without any load hour before the cutoff"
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
    last_load_ts: datetime | None = Field(default=None, description=LAST_LOAD_TS)


class ForecastDay(BaseModel):
    delivery_day: date = Field(description="Local delivery day (Europe/Berlin)")
    day_type: DayType | None = Field(
        description="Day type of the delivery day in the calendar of the model and the "
        "backtest: workday, saturday, or sunday_holiday for Sundays and nationwide public "
        "holidays (holidays of single states are workdays). The backtest metrics of scope "
        "day_type use the same values. Always set by this version; a client should read null "
        "or a missing field (API 0.1.5 and earlier) as unknown"
    )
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
        description="Seconds from the end of the newest quarter hour to now; negative for "
        "series published ahead of their delivery time (the SMARD grid load forecast and "
        "the day-ahead price)"
    )


RUN_STATUS = (
    "Outcome of the run. `ok`: the data was loaded and every follow-up step succeeded; "
    "the run can still have warnings. `partial`: fresh data was published, but an "
    "error occurred that does not affect the newest data: a chunk of a week that ended "
    "more than seven days ago could not be loaded, values were withdrawn from a recent "
    "week of a series other than the grid load, or a follow-up step (forecast, backtest) "
    "failed; `errors` is then above zero (a run stored before schema version 3 can be "
    "`partial` without any logged error: a failed step was not logged then, and a "
    "recent source gap made the run `partial`). `failed`: recent data could not be "
    "loaded, "
    "recent grid load values were withdrawn, or the run stopped with an unexpected "
    "error. `aborted`: the run was interrupted and closed by the next run. `running`: "
    "the run has not finished yet"
)
RUN_ISSUES = (
    "Up to five errors and warnings of the run, errors first, in the order they were "
    "logged. The counts in `errors` and `warnings` are the full numbers"
)


class RunIssue(BaseModel):
    level: Literal["error", "warning"] = Field(
        description="`error`: something failed. `warning`: a known state of the source "
        "that the pipeline cannot change, such as quarter hours SMARD did not publish in a "
        "week that ended in the last seven days, or a forecast skipped because no load value "
        "of the 24 hours before the cutoff is available; a warning does not change the run "
        "status"
    )
    series: str | None = Field(
        description="Series key the issue belongs to; null for an error or warning of the "
        "run itself, such as a failed follow-up step or a skipped forecast"
    )
    message: str = Field(description="Short description, without source URLs")


class LoadRunInfo(BaseModel):
    run_id: str
    mode: str = Field(
        description="`incremental` (the hourly run and `gridload ingest`) or `backfill`"
    )
    status: str = Field(description=RUN_STATUS)
    started_at: datetime
    finished_at: datetime | None
    errors: int = Field(description="Number of errors the run logged")
    warnings: int = Field(description="Number of warnings the run logged")
    issues: list[RunIssue] = Field(description=RUN_ISSUES)


class LastForecast(BaseModel):
    model: str
    delivery_day: date
    issued_at: datetime = Field(description=ISSUED_AT)
    degraded: bool | None = Field(default=None, description=DEGRADED)
    degraded_checks: list[str] | None = Field(default=None, description=DEGRADED_CHECKS)
    served_model: str | None = Field(default=None, description=SERVED_MODEL)
    last_load_ts: datetime | None = Field(default=None, description=LAST_LOAD_TS)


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
