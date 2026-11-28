"""Replay a stall of the SMARD load before the cutoff and score the forecast it leaves.

Usage: ``uv run python scripts/stall_replay.py --last-day 2026-11-19 [--days 31]
[--stall-hours 3 23] [--warehouse data/warehouse.duckdb]``

For each delivery day of the window, the load of the given number of hours before the
cutoff is removed, as if SMARD had not published it by then, and the day is forecast
with what is left. One LightGBM model is trained on the days before the window (the
pipeline retrains for every day), so the figures are indicative, not a backtest. The
table shows MAPE and mean error (bias, MWh per hour) of LightGBM with complete inputs,
LightGBM with the stalled inputs, the forecast the pipeline serves (the baseline when
:func:`gridload.forecast.model.unseen_missing` finds an input LightGBM never had
missing in training) and the baseline. The warehouse is opened read-only.
"""

import argparse
import sys
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import duckdb
import numpy as np

from gridload.forecast import calendar as cal
from gridload.forecast.features import History, actuals, baseline_week, day_features
from gridload.forecast.model import FeatureStore, predict, train, unseen_missing
from gridload.forecast.service import degraded_checks, load_history, training_start

ROOT = Path(__file__).resolve().parent.parent


def _day(value: str) -> date:
    try:
        return datetime.strptime(value, "%Y-%m-%d").replace(tzinfo=UTC).date()
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"expected YYYY-MM-DD, got {value!r}") from exc


def _stalled(load: History, cutoff: datetime, hours: int) -> History:
    keep = load.ts < int((cutoff - timedelta(hours=hours)).timestamp() * 1000)
    return History(load.ts[keep], load.values[keep])


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--last-day", type=_day, required=True, help="last delivery day")
    parser.add_argument("--days", type=int, default=31, help="delivery days (default 31)")
    parser.add_argument("--stall-hours", type=int, nargs="+", default=[3, 23], help="default: 3 23")
    parser.add_argument("--warehouse", type=Path, default=ROOT / "data" / "warehouse.duckdb")
    args = parser.parse_args(argv)

    con = duckdb.connect(str(args.warehouse), read_only=True)
    try:
        con.execute("SET TimeZone = 'UTC'")
        load = load_history(con, "load")
    finally:
        con.close()
    first = args.last_day - timedelta(days=args.days - 1)
    store = FeatureStore.build(load, cal.days_between(training_start(load), args.last_day))
    mask = store.training_mask(first - timedelta(days=2))
    training = store.matrix[mask]
    booster = train(training, store.labels[mask])
    days = cal.days_between(first, args.last_day)
    print(f"delivery days {first} to {args.last_day}, model trained up to {first - timedelta(2)}")
    for hours in args.stall_hours:
        errors: dict[str, list[np.ndarray]] = {
            "complete": [],
            "stalled": [],
            "served": [],
            "baseline": [],
        }
        loads, checks, fallback_days, worse = [], set(), 0, {"stalled": 0, "served": 0}
        for day in days:
            stalled = _stalled(load, cal.cutoff_for(day), hours)
            rows = day_features(stalled, day)
            actual = actuals(load, rows.targets)
            model = predict(booster, rows.matrix)
            baseline = baseline_week(stalled, day)
            fallback = bool(unseen_missing(training, rows.matrix))
            fallback_days += fallback
            served = baseline if fallback else model
            complete = predict(booster, store.matrix[store.day_mask(day)])
            for key, values in (
                ("complete", complete),
                ("stalled", model),
                ("served", served),
                ("baseline", baseline),
            ):
                errors[key].append(values - actual)
            base_mape = np.nanmean(np.abs(baseline - actual) / actual)
            worse["stalled"] += bool(np.nanmean(np.abs(model - actual) / actual) > base_mape)
            worse["served"] += bool(np.nanmean(np.abs(served - actual) / actual) > base_mape)
            loads.append(actual)
            checks |= set(degraded_checks(stalled, day, cutoff_hour_missing=hours > 0))
        load_all = np.concatenate(loads)
        print(f"\nstall of {hours} h before the cutoff; failed checks: {', '.join(sorted(checks))}")
        print(f"baseline served on {fallback_days} of {len(days)} days")
        print("forecast   MAPE %   bias MWh   days worse than baseline")
        for key, parts in errors.items():
            error = np.concatenate(parts)
            mape = 100 * np.nanmean(np.abs(error) / load_all)
            count = str(worse[key]) if key in worse else ""
            print(f"{key:9s} {mape:6.2f} {np.nanmean(error):+10.0f}   {count}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
