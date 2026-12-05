import { addDays, berlinParts, dayShort, localDay, wallClock } from './time'

/** True when the hours span seven complete local days ending with `end`. */
export function coversFullDays(stamps: readonly string[], start: string, end: string): boolean {
  const first = stamps[0]
  const last = stamps.at(-1)
  return (
    first !== undefined &&
    last !== undefined &&
    localDay(first) === start &&
    wallClock(first) === '00:00' &&
    localDay(last) === end &&
    wallClock(last) === '23:00'
  )
}

/** Neighbours of the shown day in the list (newest first), even if the day is not listed. */
export function neighbours(days: readonly string[], current: string) {
  return {
    older: days.find((d) => d < current),
    newer: days.findLast((d) => d > current),
  }
}

/**
 * Age of the load data now: the API reports it at response time, so the time since
 * that response is added. The stale warning can thus appear in a tab left open.
 */
export function dataAgeSeconds(ageSeconds: number, fetchedAt: number, now: number): number {
  return ageSeconds + Math.max(0, now - fetchedAt) / 1000
}

/**
 * The newest day that is due at `instant`: the Berlin day of the instant, or the next day
 * from the Berlin wall-clock time `from` ("HH:MM") on. Null if the instant cannot be read.
 */
export function dueDayAt(instant: string, from: string): string | null {
  const epoch = Date.parse(instant)
  if (Number.isNaN(epoch)) {
    return null
  }
  const { day, time } = berlinParts(new Date(epoch))
  return time >= from ? addDays(day, 1) : day
}

/**
 * Whether the Berlin day `day` has ended at `instant`, so that its actual load can be complete.
 * False if the instant cannot be read.
 */
export function dayEndedAt(day: string, instant: string): boolean {
  const epoch = Date.parse(instant)
  return !Number.isNaN(epoch) && day < berlinParts(new Date(epoch)).day
}

/**
 * From this Berlin time on, the forecast for the next day is expected to be served. The
 * pipeline computes it in the first hourly run after 12:00 that finds the load up to 10:00,
 * and from 20:00 (DEGRADED_AFTER) without that load, so the run at 20:05 issues it at the
 * latest unless no load of the 24 hours before the cutoff is available; one more hour covers
 * that run and the publication of its snapshot.
 */
export const FORECAST_DUE_FROM = '21:00'

/** From this Berlin time on, the hourly runs issue the forecast for the next day. */
export const FORECAST_FROM = '12:00'

/**
 * The next forecast the pipeline is expected to issue at `instant`, and when, for the note on
 * missing forecasts: before 12:00 the one for tomorrow, between 12:00 and 21:00 today; from
 * 12:00 it is due by 21:00 (FORECAST_DUE_FROM); from 21:00 on the next one is the one for the
 * day after tomorrow, between 12:00 and 21:00 tomorrow. Null if the instant cannot be read.
 */
export function nextForecast(instant: string): { day: string; when: string } | null {
  const epoch = Date.parse(instant)
  if (Number.isNaN(epoch)) {
    return null
  }
  const { day, time } = berlinParts(new Date(epoch))
  const window = `between ${FORECAST_FROM} and ${FORECAST_DUE_FROM}`
  if (time >= FORECAST_DUE_FROM) {
    return { day: addDays(day, 2), when: `${window} tomorrow` }
  }
  if (time >= FORECAST_FROM) {
    return { day: addDays(day, 1), when: `by ${FORECAST_DUE_FROM} today` }
  }
  return { day: addDays(day, 1), when: `${window} today` }
}

/** The calendar days from `first` to `last`, as one phrase: "Wed 2 Dec 2026 and Thu 3 ...". */
export function daysPhrase(first: string, last: string): string {
  let count = 1
  while (addDays(first, count) <= last) {
    count += 1
  }
  return count === 1
    ? dayShort(first)
    : count === 2
      ? `${dayShort(first)} and ${dayShort(last)}`
      : `the ${String(count)} days from ${dayShort(first)} to ${dayShort(last)}`
}

/**
 * The days after the newest forecast for which a forecast is due at `instant` but none is
 * served, or null if the newest forecast is the one due (or a later one). Calendar days, so
 * a clock change does not matter.
 */
export function missingForecastDays(
  newest: string,
  instant: string,
): { first: string; last: string } | null {
  const due = dueDayAt(instant, FORECAST_DUE_FROM)
  if (due === null || newest >= due) {
    return null
  }
  return { first: addDays(newest, 1), last: due }
}
