"""Heartbeat file for the pipeline container healthcheck.

The scheduled job updates the file while it runs and when it finishes. The
container is healthy while a run is in progress and has reported recently.
Otherwise it is healthy when all of these hold:

- the last run with status ok or partial is younger than ``max_age``;
- the newest load value is younger than ``max_data_age``, so a source that
  stops updating is noticed even though every run succeeds;
- the newest issued forecast covers the day due (:func:`due_forecast_day`), the
  rule the dashboard uses for its note on a missing forecast, so a forecast
  step that fails or is skipped every day is noticed although the runs succeed.
  A heartbeat without a forecast day (a new volume before its first forecast, or
  a file written by an earlier version) passes this check before
  ``FORECAST_DUE_FROM`` and fails it from then until midnight.
"""

import json
import os
from dataclasses import asdict, dataclass
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path

from gridload import timezones as tz

# Berlin wall-clock time from which the forecast for the next day is due. Same value
# as FORECAST_DUE_FROM in web/src/lib/days.ts (a test keeps them equal).
FORECAST_DUE_FROM = time(21, 0)


@dataclass(frozen=True)
class Heartbeat:
    state: str  # running | idle
    # last_success: end of the last run with status ok or partial (fresh data loaded).
    updated_at: str
    last_success: str | None = None
    last_status: str | None = None
    newest_load: str | None = None
    # Delivery day (ISO date) of the newest LightGBM forecast run, as /status reports it.
    newest_forecast_day: str | None = None


def write(path: Path, beat: Heartbeat) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(asdict(beat)), encoding="utf-8")
    os.replace(tmp, path)


def read(path: Path) -> Heartbeat | None:
    """Read the heartbeat; None if missing or malformed (including bad timestamps)."""
    try:
        beat = Heartbeat(**json.loads(path.read_text(encoding="utf-8")))
        for stamp in (beat.updated_at, beat.last_success, beat.newest_load):
            if stamp is not None and datetime.fromisoformat(stamp).utcoffset() is None:
                raise ValueError("timestamp without time zone")
        if beat.newest_forecast_day is not None:
            date.fromisoformat(beat.newest_forecast_day)
    except OSError, ValueError, TypeError:
        return None
    return beat


def due_forecast_day(now: datetime) -> date:
    """The newest delivery day whose forecast is due at ``now``.

    The Berlin day of ``now``, or the next day from ``FORECAST_DUE_FROM`` Berlin time
    on; the Python counterpart of ``dueDayAt`` in web/src/lib/days.ts.
    """
    local = now.astimezone(tz.BERLIN)
    return local.date() + timedelta(days=1) if local.time() >= FORECAST_DUE_FROM else local.date()


def forecast_is_current(beat: Heartbeat, now: datetime) -> bool:
    """Whether the newest forecast covers the day due, see the module docstring."""
    if beat.newest_forecast_day is None:
        return now.astimezone(tz.BERLIN).time() < FORECAST_DUE_FROM
    return date.fromisoformat(beat.newest_forecast_day) >= due_forecast_day(now)


def is_healthy(
    beat: Heartbeat | None,
    now: datetime,
    *,
    max_age: timedelta = timedelta(hours=26),
    max_data_age: timedelta = timedelta(hours=12),
    running_grace: timedelta = timedelta(minutes=15),
) -> bool:
    if beat is None:
        return False
    if beat.state == "running" and now - datetime.fromisoformat(beat.updated_at) <= running_grace:
        return True
    if beat.last_success is None or beat.newest_load is None:
        return False
    return (
        now - datetime.fromisoformat(beat.last_success) <= max_age
        and now - datetime.fromisoformat(beat.newest_load) <= max_data_age
        and forecast_is_current(beat, now)
    )


def check(path: Path) -> bool:
    """Whether the heartbeat at ``path`` reports a healthy pipeline now."""
    return is_healthy(read(path), datetime.now(UTC))


def now_iso() -> str:
    return datetime.now(UTC).isoformat()
