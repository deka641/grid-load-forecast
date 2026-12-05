"""Client and validation for the SMARD chart data backend.

SMARD publishes each series in weekly chunks that start on Monday 00:00
Europe/Berlin. An index file lists the chunk start timestamps; each chunk file
holds ``[epoch_ms_utc, value | null]`` pairs. The backend is not a documented
API, so every response is validated strictly: a malformed, empty, truncated or
undecodable response, or a chunk with irregular or out of range timestamps or
values, raises :class:`ChunkValidationError` and is never treated as "no data".
Missing values (``null``) are allowed and reported as gaps by the caller.
"""

import hashlib
import itertools
import json
import math
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, cast

import httpx2
import polars as pl

from gridload.config import DEFAULT_BASE_URL, USER_AGENT
from gridload.series import Series
from gridload.timezones import BERLIN

QUARTER_HOUR_MS = 15 * 60 * 1000
RESOLUTION = "quarterhour"
RETRY_STATUS = frozenset({429, 500, 502, 503, 504})
# Upper bound for one response body, checked while reading, both as received
# (compressed) and as decoded, so a gzip bomb is stopped early. Measured on
# 2026-12-05 with 12 live requests: the largest body was the grid load chunk of
# the autumn clock change week (676 values) with 16,886 bytes; the other chunks
# had 14,777 to 16,606 bytes, the index files 5,994 to 8,738 bytes. SMARD sent
# all of them without compression. The limit is about 20 times the largest.
MAX_RESPONSE_BYTES = 350_000
# Wall clock limit for reading the body of one request attempt; the header is bounded
# only by the per read timeout.
# The per read timeout of 30 s does not bound a body that arrives a byte at a time.
# The largest measured body (16.9 kB, see above) arrives in well under a second;
# 60 s leaves room for one read that waits close to its full 30 s and still ends
# a drip early. The limit is checked whenever bytes arrive, so an attempt can run
# over it by one read (30 s). An attempt over the limit counts as transient and is
# retried, so one request takes at most 5 attempts of 90 s plus 15 s of backoff
# (about 8 min), and five consecutive failed requests stop the run after about
# 40 min, well inside the 3 h cap, so the run still publishes.
REQUEST_DEADLINE_SECONDS = 60.0


class SourceError(RuntimeError):
    """The source could not be reached or answered with an error.

    ``transient`` marks timeouts, connection errors and overload statuses, which
    point to an unavailable source rather than a problem with one file.
    """

    def __init__(self, message: str, *, transient: bool = False) -> None:
        super().__init__(message)
        self.transient = transient


class ChunkValidationError(ValueError):
    """A response does not have the expected structure or completeness."""


@dataclass(frozen=True)
class RawChunk:
    """One fetched chunk file, kept verbatim for auditing and reprocessing."""

    series_key: str
    chunk_ts: int
    payload: bytes

    @property
    def sha256(self) -> str:
        return hashlib.sha256(self.payload).hexdigest()


def ms_to_datetime(ms: int) -> datetime:
    return datetime.fromtimestamp(ms / 1000, UTC)


class _DeadlineExceededError(Exception):
    """One request attempt took longer than the wall clock limit."""


def chunk_end_ms(chunk_ts: int) -> int:
    """Return the exclusive end of the weekly chunk starting at ``chunk_ts``.

    The chunk covers seven local calendar days, so it is 167 hours long in the
    week of the spring clock change and 169 hours in the autumn week.
    """
    try:
        start_local = ms_to_datetime(chunk_ts).astimezone(BERLIN)
        end_naive = start_local.replace(tzinfo=None) + timedelta(days=7)
        end_ms = int(end_naive.replace(tzinfo=BERLIN).astimezone(UTC).timestamp() * 1000)
    except (OverflowError, OSError, ValueError) as exc:
        # Python reports a timestamp outside the datetime range in several ways.
        raise ChunkValidationError(f"chunk timestamp {chunk_ts} is out of range: {exc}") from exc
    if (start_local.weekday(), start_local.hour, start_local.minute) != (0, 0, 0):
        raise ChunkValidationError(
            f"chunk {chunk_ts} does not start on Monday 00:00 Europe/Berlin: {start_local}"
        )
    return end_ms


def parse_index(payload: bytes) -> list[int]:
    """Parse and validate an index file into sorted chunk timestamps."""
    data = _load_json(payload)
    stamps = data.get("timestamps") if isinstance(data, dict) else None
    if not isinstance(stamps, list) or not stamps:
        raise ChunkValidationError("index has no timestamps")
    if not all(isinstance(t, int) and not isinstance(t, bool) for t in stamps):
        raise ChunkValidationError("index contains non-integer timestamps")
    if any(b <= a for a, b in itertools.pairwise(stamps)):
        raise ChunkValidationError("index timestamps are not strictly increasing")
    for ts in stamps:
        chunk_end_ms(ts)
    return list(stamps)


def parse_chunk(series: Series, chunk_ts: int, payload: bytes, *, is_open: bool) -> pl.DataFrame:
    """Validate a chunk and return its non-null values.

    Rules:
    - the series starts exactly at ``chunk_ts`` and advances in 15 minute steps;
    - it covers the whole local week (668, 672 or 676 values, depending on clock changes);
    - values are finite numbers, energy values are not negative;
    - ``null`` marks a value SMARD does not publish. It is expected at the end of
      an open chunk (one that has not ended yet, or ended a few hours ago) and also
      occurs as a permanent gap in older data (the first days of the history,
      some single days). Null points are never returned as values; the caller
      records gaps. A completed chunk without a single value is an error.
    """
    data = _load_json(payload)
    rows = data.get("series") if isinstance(data, dict) else None
    if not isinstance(rows, list) or not rows:
        raise ChunkValidationError(f"{series.key} chunk {chunk_ts}: empty series")

    expected = (chunk_end_ms(chunk_ts) - chunk_ts) // QUARTER_HOUR_MS
    if len(rows) != expected:
        raise ChunkValidationError(
            f"{series.key} chunk {chunk_ts}: {len(rows)} points, expected {expected}"
        )

    stamps: list[int] = []
    values: list[float | None] = []
    for i, row in enumerate(rows):
        if not (isinstance(row, list) and len(row) == 2):
            raise ChunkValidationError(f"{series.key} chunk {chunk_ts}: malformed point {i}")
        ts, value = row
        if not isinstance(ts, int) or isinstance(ts, bool):
            raise ChunkValidationError(f"{series.key} chunk {chunk_ts}: bad timestamp at {i}")
        if ts != chunk_ts + i * QUARTER_HOUR_MS:
            raise ChunkValidationError(
                f"{series.key} chunk {chunk_ts}: gap or wrong step at point {i}"
            )
        if value is not None:
            if isinstance(value, bool) or not isinstance(value, int | float):
                raise ChunkValidationError(f"{series.key} chunk {chunk_ts}: bad value at {i}")
            try:
                value = float(value)
            except OverflowError as exc:
                raise ChunkValidationError(
                    f"{series.key} chunk {chunk_ts}: value out of range at {i}"
                ) from exc
            if not math.isfinite(value):
                raise ChunkValidationError(f"{series.key} chunk {chunk_ts}: non-finite at {i}")
            if series.non_negative and value < 0:
                raise ChunkValidationError(f"{series.key} chunk {chunk_ts}: negative at {i}")
        stamps.append(ts)
        values.append(value)

    present = [i for i, v in enumerate(values) if v is not None]
    if not present and not is_open:
        raise ChunkValidationError(f"{series.key} chunk {chunk_ts}: no values in a completed chunk")

    return pl.DataFrame(
        {"ts_ms": [stamps[i] for i in present], "value": [values[i] for i in present]},
        schema={"ts_ms": pl.Int64, "value": pl.Float64},
    ).with_columns(
        pl.from_epoch("ts_ms", time_unit="ms").dt.replace_time_zone("UTC").alias("ts_utc")
    )


def _load_json(payload: bytes) -> Any:
    if not payload:
        raise ChunkValidationError("empty response body")
    try:
        return json.loads(payload)
    except (ValueError, RecursionError) as exc:
        # ValueError covers broken JSON, bytes that are not UTF-8 and integers
        # longer than Python's digit limit; RecursionError very deep nesting.
        raise ChunkValidationError(f"response is not valid JSON: {type(exc).__name__}") from exc


def _retry_after(value: str | None, cap: float = 60.0) -> float:
    """Seconds from a Retry-After header (numeric form only), capped."""
    try:
        return min(max(float(value), 0.0), cap) if value else 0.0
    except ValueError:
        return 0.0


class SmardClient:
    """Throttled HTTP client with retry and backoff for transient errors."""

    def __init__(
        self,
        client: httpx2.Client,
        *,
        base_url: str = DEFAULT_BASE_URL,
        min_interval: float = 0.5,
        retries: int = 4,
        backoff: float = 1.0,
        max_bytes: int = MAX_RESPONSE_BYTES,
        sleep: Callable[[float], None] = time.sleep,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._client = client
        self._base_url = base_url.rstrip("/")
        self._min_interval = min_interval
        self._retries = retries
        self._backoff = backoff
        self._max_bytes = max_bytes
        self._sleep = sleep
        self._clock = clock
        self._last_request: float | None = None

    @classmethod
    def create(cls, base_url: str = DEFAULT_BASE_URL) -> SmardClient:
        # Only gzip: the pipeline never needs the zstd or deflate decoders.
        http = httpx2.Client(
            headers={
                "User-Agent": USER_AGENT,
                "Accept": "application/json",
                "Accept-Encoding": "gzip",
            },
            timeout=httpx2.Timeout(30.0),
            follow_redirects=False,
        )
        return cls(http, base_url=base_url)

    def close(self) -> None:
        self._client.close()

    def index(self, series: Series) -> list[int]:
        url = f"{self._base_url}/{series.filter_id}/{series.region}/index_{RESOLUTION}.json"
        return parse_index(self._get(url))

    def chunk(self, series: Series, chunk_ts: int) -> RawChunk:
        name = f"{series.filter_id}_{series.region}_{RESOLUTION}_{chunk_ts}.json"
        url = f"{self._base_url}/{series.filter_id}/{series.region}/{name}"
        return RawChunk(series.key, chunk_ts, self._get(url))

    def fetch(self, path: str) -> bytes:
        """Fetch any file below the base URL (throttled, with retry)."""
        return self._get(f"{self._base_url}/{path.lstrip('/')}")

    def _throttle(self) -> None:
        if self._last_request is not None:
            wait = self._min_interval - (self._clock() - self._last_request)
            if wait > 0:
                self._sleep(wait)
        self._last_request = self._clock()

    def _get(self, url: str) -> bytes:
        attempt = 0
        while True:
            retry_after = 0.0
            self._throttle()
            ends_at = self._clock() + REQUEST_DEADLINE_SECONDS
            try:
                with self._client.stream("GET", url) as response:
                    if response.status_code == 200:
                        raw = cast(httpx2.SyncByteStream, response.stream)
                        response.stream = _DeadlineStream(raw, self._clock, ends_at)
                        return self._read_body(url, response)
                    error: str = f"HTTP {response.status_code}"
                    if response.status_code not in RETRY_STATUS:
                        raise SourceError(f"{url}: {error}")
                    retry_after = _retry_after(response.headers.get("Retry-After"))
            except httpx2.DecodingError as exc:
                # A body that does not decode (a corrupt gzip stream) is a broken
                # file, like broken JSON; the next attempt would get the same file.
                raise ChunkValidationError(
                    f"{url}: response body cannot be decoded: {exc}"
                ) from exc
            except (httpx2.TransportError, _DeadlineExceededError) as exc:
                error = f"{type(exc).__name__}: {exc}"
            if attempt >= self._retries:
                raise SourceError(f"{url}: {error} after {attempt + 1} attempts", transient=True)
            self._sleep(max(self._backoff * 2**attempt, retry_after))
            attempt += 1

    def _read_body(self, url: str, response: httpx2.Response) -> bytes:
        """Read the body and stop as soon as it exceeds ``max_bytes``.

        ``num_bytes_downloaded`` counts the bytes as received, the decoded pieces
        count them after gzip decoding. httpx2 decodes in steps of at most 1 MiB,
        so no more than the limit plus one step is held in memory. An oversized
        body is not retried: the next attempt would get the same file.
        """
        parts: list[bytes] = []
        decoded = 0
        for piece in response.iter_bytes():
            decoded += len(piece)
            parts.append(piece)
            self._check_size(url, response.num_bytes_downloaded, decoded)
        self._check_size(url, response.num_bytes_downloaded, decoded)
        return b"".join(parts)

    def _check_size(self, url: str, received: int, decoded: int) -> None:
        if received > self._max_bytes or decoded > self._max_bytes:
            raise SourceError(
                f"{url}: response larger than the limit of {self._max_bytes} bytes "
                f"(stopped after {received} bytes received, {decoded} bytes decoded)"
            )


class _DeadlineStream(httpx2.SyncByteStream):
    """Pass the raw body through and stop once the request deadline has passed.

    The check runs on the bytes as received, before decoding, so a compressed
    body that decodes to nothing for a long time is stopped as well.
    """

    def __init__(
        self, inner: httpx2.SyncByteStream, clock: Callable[[], float], ends_at: float
    ) -> None:
        self._inner = inner
        self._clock = clock
        self._ends_at = ends_at

    def __iter__(self) -> Iterator[bytes]:
        self._check()
        for piece in self._inner:
            self._check()
            yield piece

    def close(self) -> None:
        self._inner.close()

    def _check(self) -> None:
        if self._clock() > self._ends_at:
            raise _DeadlineExceededError(
                f"response not complete within the request deadline of "
                f"{REQUEST_DEADLINE_SECONDS:.0f} s"
            )


def missing_points(frame: pl.DataFrame, chunk_ts: int, *, is_open: bool) -> tuple[int, int | None]:
    """Count quarter hours the source left out of a chunk, and the first of them.

    For an open chunk the trailing run after the newest value is not a gap (those
    values are simply not published yet).
    """
    expected = (chunk_end_ms(chunk_ts) - chunk_ts) // QUARTER_HOUR_MS
    stamps = set(frame["ts_ms"].to_list())
    grid = [chunk_ts + i * QUARTER_HOUR_MS for i in range(expected)]
    if is_open:
        newest = max(stamps) if stamps else chunk_ts - QUARTER_HOUR_MS
        grid = [t for t in grid if t <= newest]
    missing = [t for t in grid if t not in stamps]
    return len(missing), (missing[0] if missing else None)
