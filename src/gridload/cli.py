"""Command line entry point: ``gridload backfill|ingest|run|backtest|status|healthcheck``."""

import argparse
import logging
import sys
from collections.abc import Sequence
from datetime import UTC, datetime

from gridload import __version__
from gridload.config import Settings
from gridload.pipeline import heartbeat
from gridload.series import select

DESCRIPTION = (
    "Pipeline commands of grid-load-forecast: load SMARD data, issue the forecast, "
    "run the backtest and report the state."
)


def _date(value: str) -> datetime:
    try:
        return datetime.strptime(value, "%Y-%m-%d").replace(tzinfo=UTC)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"expected YYYY-MM-DD, got {value!r}") from exc


def _non_negative(value: str) -> int:
    try:
        number = int(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"expected a whole number, got {value!r}") from exc
    if number < 0:
        raise argparse.ArgumentTypeError(f"must not be negative, got {number}")
    return number


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="gridload", description=DESCRIPTION)
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    backfill = sub.add_parser("backfill", help="load the full history (or from --since)")
    backfill.add_argument("--since", type=_date, help="first day to load, YYYY-MM-DD (UTC)")
    backfill.add_argument("--series", nargs="+", metavar="KEY", help="limit to these series")

    ingest = sub.add_parser("ingest", help="load missing, incomplete and recent chunks")
    ingest.add_argument("--series", nargs="+", metavar="KEY", help="limit to these series")
    ingest.add_argument(
        "--refetch-weeks",
        type=_non_negative,
        default=4,
        help="also reload the newest N weekly chunks to pick up corrections (default 4)",
    )
    ingest.add_argument(
        "--accept-withdrawals",
        action="store_true",
        help="accept values that SMARD removed beyond a short open tail (deletes them locally)",
    )

    sub.add_parser(
        "run",
        help="scheduled job: load data, issue the forecast when due, refresh a stale "
        "backtest, publish the snapshot",
    )

    backtest = sub.add_parser("backtest", help="run the rolling-origin backtest and store it")
    backtest.add_argument(
        "--days",
        type=int,
        default=365,
        # Literal limits: importing the backtest module here would load LightGBM for
        # every command; a test keeps them equal to MIN/MAX_BACKTEST_DAYS.
        help="evaluation days, 7 to 36500 (default 365)",
    )
    sub.add_parser(
        "status",
        help="print runs, coverage per series and the errors and warnings of the last run as JSON",
    )
    sub.add_parser("healthcheck", help="exit 0 if the pipeline is healthy")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    # One line per HTTP request would bury the run summary.
    logging.getLogger("httpx2").setLevel(logging.WARNING)
    settings = Settings.from_env()
    if args.command == "healthcheck":
        return 0 if heartbeat.check(settings.heartbeat_path) else 1
    # Imported here: the container health check runs the command above every
    # minute and needs neither the database nor the forecast stack.
    from gridload.forecast.backtest import check_backtest_days  # noqa: PLC0415
    from gridload.pipeline import jobs  # noqa: PLC0415

    if args.command == "status":
        print(jobs.dumps(jobs.status(settings)))
        return 0
    if args.command == "backtest":
        try:
            check_backtest_days(args.days)
        except ValueError as exc:
            print(f"error: --days {exc}", file=sys.stderr)
            return 2
        stored = jobs.backtest(settings, days=args.days)
        print(stored)
        return 0 if stored.startswith("backtest") else 1
    try:
        select(getattr(args, "series", None), include_prices=settings.include_prices)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    if args.command == "backfill":
        result = jobs.load(settings, mode="backfill", keys=args.series, since=args.since)
    elif args.command == "ingest":
        result = jobs.load(
            settings,
            mode="incremental",
            keys=args.series,
            refetch_weeks=args.refetch_weeks,
            accept_withdrawals=args.accept_withdrawals,
        )
    else:
        result = jobs.load(settings, mode="incremental", post_ingest=jobs.post_ingest_steps)
    print(
        f"run {result.run_id} {result.status}: {result.loaded} chunks loaded, "
        f"{result.unchanged} unchanged, {result.rows_written} values written, "
        f"{len(result.errors)} errors, {len(result.warnings)} warnings"
    )
    for error in result.errors:
        print(f"  error: {error}", file=sys.stderr)
    for warning in result.warnings:
        print(f"  warning: {warning}", file=sys.stderr)
    return 0 if result.status in {"ok", "partial"} else 1
