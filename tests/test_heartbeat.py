import re
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import pytest

from gridload.pipeline import heartbeat
from gridload.pipeline.heartbeat import Heartbeat, due_forecast_day, is_healthy
from tests.fake_smard import FIXTURE_NOW


def iso(delta: timedelta) -> str:
    return (FIXTURE_NOW - delta).isoformat()


def test_round_trip(tmp_path: Path) -> None:
    path = tmp_path / "sub" / "hb.json"
    beat = Heartbeat("idle", iso(timedelta()), iso(timedelta(hours=1)), "ok")
    heartbeat.write(path, beat)
    assert heartbeat.read(path) == beat


def test_missing_or_corrupt_file_reads_as_none(tmp_path: Path) -> None:
    assert heartbeat.read(tmp_path / "none.json") is None
    (tmp_path / "bad.json").write_text("{not json")
    assert heartbeat.read(tmp_path / "bad.json") is None
    (tmp_path / "wrong.json").write_text('{"unexpected": 1}')
    assert heartbeat.read(tmp_path / "wrong.json") is None
    (tmp_path / "bad_ts.json").write_text('{"state": "idle", "updated_at": "yesterday"}')
    assert heartbeat.read(tmp_path / "bad_ts.json") is None
    (tmp_path / "naive.json").write_text(
        '{"state": "idle", "updated_at": "2026-11-20T10:00:00+00:00", '
        '"last_success": "2026-11-20T09:00:00"}'
    )
    assert heartbeat.read(tmp_path / "naive.json") is None


def test_health_rules() -> None:
    fresh = iso(timedelta(hours=2))
    assert not is_healthy(None, FIXTURE_NOW)
    assert is_healthy(Heartbeat("running", iso(timedelta(minutes=5))), FIXTURE_NOW)
    assert not is_healthy(Heartbeat("running", iso(timedelta(minutes=30))), FIXTURE_NOW)
    assert is_healthy(
        Heartbeat("idle", iso(timedelta()), iso(timedelta(hours=25)), "ok", fresh), FIXTURE_NOW
    )
    assert not is_healthy(
        Heartbeat("idle", iso(timedelta()), iso(timedelta(hours=27)), "ok", fresh), FIXTURE_NOW
    )
    assert not is_healthy(Heartbeat("idle", iso(timedelta()), None, "failed", fresh), FIXTURE_NOW)
    # Every run succeeds, but the source stopped publishing new values.
    stale_data = Heartbeat(
        "idle", iso(timedelta()), iso(timedelta(hours=1)), "ok", iso(timedelta(hours=13))
    )
    assert not is_healthy(stale_data, FIXTURE_NOW)
    assert not is_healthy(
        Heartbeat("idle", iso(timedelta()), iso(timedelta(hours=1)), "ok"), FIXTURE_NOW
    )
    stale_run_recent_success = Heartbeat(
        "running", iso(timedelta(hours=2)), iso(timedelta(hours=3)), None, fresh
    )
    assert is_healthy(stale_run_recent_success, FIXTURE_NOW)


def test_now_iso_is_utc() -> None:
    assert datetime.fromisoformat(heartbeat.now_iso()).utcoffset() == timedelta(0)


ROOT = Path(__file__).resolve().parent.parent


def at(year: int, month: int, day: int, hour: int, minute: int = 0, second: int = 0) -> datetime:
    return datetime(year, month, day, hour, minute, second, tzinfo=UTC)


def healthy_at(now: datetime, forecast_day: str | None) -> bool:
    """Health at ``now`` of a pipeline whose last run succeeded with fresh load data."""
    fresh = (now - timedelta(hours=1)).isoformat()
    return is_healthy(Heartbeat("idle", fresh, fresh, "ok", fresh, forecast_day), now)


def test_due_rule_matches_the_dashboard() -> None:
    text = (ROOT / "web" / "src" / "lib" / "days.ts").read_text(encoding="utf-8")
    match = re.search(r"export const FORECAST_DUE_FROM = '(\d\d:\d\d)'", text)
    assert match is not None
    assert heartbeat.FORECAST_DUE_FROM.strftime("%H:%M") == match[1]


@pytest.mark.parametrize(
    ("before", "boundary", "day"),
    [
        # 21:00 Berlin is 20:00 UTC in winter time and 19:00 UTC in summer time.
        (at(2026, 11, 20, 19, 59, 59), at(2026, 11, 20, 20), date(2026, 11, 20)),
        # The day before the change to summer time (still CET), the change day (CEST
        # from 03:00) and the day after.
        (at(2026, 3, 28, 19, 59, 59), at(2026, 3, 28, 20), date(2026, 3, 28)),
        (at(2026, 3, 29, 18, 59, 59), at(2026, 3, 29, 19), date(2026, 3, 29)),
        (at(2026, 3, 30, 18, 59, 59), at(2026, 3, 30, 19), date(2026, 3, 30)),
        # The day before the change to winter time (still CEST), the change day (CET
        # from 03:00) and the day after.
        (at(2026, 10, 24, 18, 59, 59), at(2026, 10, 24, 19), date(2026, 10, 24)),
        (at(2026, 10, 25, 19, 59, 59), at(2026, 10, 25, 20), date(2026, 10, 25)),
        (at(2026, 10, 26, 19, 59, 59), at(2026, 10, 26, 20), date(2026, 10, 26)),
    ],
)
def test_forecast_for_the_next_day_is_due_from_21_berlin(
    before: datetime, boundary: datetime, day: date
) -> None:
    following = day + timedelta(days=1)
    assert due_forecast_day(before) == day
    assert due_forecast_day(boundary) == following
    # Only the forecast for the current day: healthy one second before 21:00, not at 21:00.
    assert healthy_at(before, day.isoformat())
    assert not healthy_at(boundary, day.isoformat())
    # The forecast for the next day, or a later one, is enough on either side.
    assert healthy_at(before, following.isoformat())
    assert healthy_at(boundary, following.isoformat())
    assert healthy_at(boundary, (following + timedelta(days=1)).isoformat())


def test_missing_forecast_stays_unhealthy_past_midnight() -> None:
    # Winter time: 23:59 and 00:00 Berlin are 22:59 and 23:00 UTC.
    before_midnight = at(2026, 11, 20, 22, 59)
    midnight = at(2026, 11, 20, 23)
    assert due_forecast_day(before_midnight) == date(2026, 11, 21)
    assert due_forecast_day(midnight) == date(2026, 11, 21)
    assert not healthy_at(before_midnight, "2026-11-20")
    assert not healthy_at(midnight, "2026-11-20")
    # A pipeline stopped for days: unhealthy at any hour until the next forecast is issued.
    assert not healthy_at(at(2026, 11, 21, 10), "2026-11-17")
    assert healthy_at(at(2026, 11, 21, 12), "2026-11-22")


def test_without_a_forecast_day_only_the_evening_is_unhealthy() -> None:
    # A new volume (or a heartbeat of an earlier version) has no forecast day yet.
    assert healthy_at(at(2026, 11, 20, 19, 59, 59), None)
    assert not healthy_at(at(2026, 11, 20, 20), None)
    assert not healthy_at(at(2026, 11, 20, 22, 59, 59), None)
    assert healthy_at(at(2026, 11, 20, 23), None)


def test_forecast_rule_keeps_the_running_and_load_rules() -> None:
    late = at(2026, 11, 20, 21)
    # A run in progress is healthy even with a missing forecast.
    running = Heartbeat(
        "running", (late - timedelta(minutes=5)).isoformat(), None, None, None, "2026-11-01"
    )
    assert is_healthy(running, late)
    # A current forecast does not hide stale load data or an old last success.
    hour_ago = (late - timedelta(hours=1)).isoformat()
    stale_load = (late - timedelta(hours=13)).isoformat()
    old_success = (late - timedelta(hours=27)).isoformat()
    assert not is_healthy(
        Heartbeat("idle", hour_ago, hour_ago, "ok", stale_load, "2026-11-21"), late
    )
    assert not is_healthy(
        Heartbeat("idle", hour_ago, old_success, "failed", hour_ago, "2026-11-21"), late
    )


def test_forecast_day_is_read_and_validated(tmp_path: Path) -> None:
    path = tmp_path / "hb.json"
    beat = Heartbeat(
        "idle", iso(timedelta()), iso(timedelta()), "ok", iso(timedelta()), "2026-11-21"
    )
    heartbeat.write(path, beat)
    assert heartbeat.read(path) == beat
    # A file written before the field existed is still read.
    path.write_text(
        '{"state": "idle", "updated_at": "2026-11-20T10:00:00+00:00", '
        '"last_success": "2026-11-20T10:00:00+00:00", "last_status": "ok", '
        '"newest_load": "2026-11-20T09:45:00+00:00"}'
    )
    old = heartbeat.read(path)
    assert old is not None
    assert old.newest_forecast_day is None
    path.write_text(
        '{"state": "idle", "updated_at": "2026-11-20T10:00:00+00:00", '
        '"newest_forecast_day": "soon"}'
    )
    assert heartbeat.read(path) is None
