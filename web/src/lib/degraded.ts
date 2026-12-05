import type { ForecastRunInfo } from '../api/client'
import type { ForecastKey } from './metrics'
import { dayShort, hourEndBerlin, localDay, offsetLabel, wallClock } from './time'

/**
 * Plain-language names of the failed input checks of a degraded forecast. The checks
 * and their meaning are listed in docs/reference/api.md under "Degraded forecasts".
 */

const LAG_DAYS: Record<string, string> = {
  lag_1d: 'one',
  lag_2d: 'two',
  lag_7d: 'seven',
  lag_14d: '14',
}

const MEAN_HOURS: Record<string, string> = {
  mean_24h: '24',
  mean_168h: '168',
}

const KNOWN = new Set([
  'cutoff_hour_missing',
  'coverage_168h',
  ...Object.keys(LAG_DAYS),
  ...Object.keys(MEAN_HOURS),
])

/** "a", "a and b", "a, b and c" */
export function joinWords(words: readonly string[]): string {
  if (words.length <= 1) {
    return words[0] ?? ''
  }
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1] ?? ''}`
}

/**
 * The missing inputs as short phrases in a fixed order. Related checks share one
 * phrase; check names this dashboard does not know end up in one generic phrase.
 */
export function missingInputs(checks: readonly string[] | null | undefined): string[] {
  const failed = new Set(checks ?? [])
  const phrases: string[] = []
  if (failed.has('cutoff_hour_missing')) {
    phrases.push('the load of the last hour before the cutoff (09:00 to 10:00 on the day before)')
  }
  const lags = Object.keys(LAG_DAYS).filter((key) => failed.has(key))
  if (lags.length > 0) {
    const days = joinWords(lags.map((key) => LAG_DAYS[key] ?? key))
    const unit = days === 'one' ? 'day' : 'days'
    phrases.push(`for some hours, the load of the same hour ${days} ${unit} earlier`)
  }
  const means = Object.keys(MEAN_HOURS).filter((key) => failed.has(key))
  if (means.length > 0) {
    const hours = joinWords(means.map((key) => MEAN_HOURS[key] ?? key))
    phrases.push(`the mean load of the ${hours} hours before the cutoff`)
  }
  if (failed.has('coverage_168h')) {
    phrases.push('more than 10\u00a0% of the load values of the 168 hours before the cutoff')
  }
  if ([...failed].some((check) => !KNOWN.has(check))) {
    phrases.push(phrases.length === 0 ? 'some of its input data' : 'other input data')
  }
  return phrases
}

/**
 * In every variant of the degraded notice: below 1181 px the key figure panel has no note of
 * its own, so the notice is where the reader learns that the backtest figures do not cover
 * the day.
 */
export const COMPLETE_INPUTS = 'The backtest figures assume complete inputs.'

/**
 * Whether the model run was issued with missing inputs or served the baseline in place of
 * LightGBM. Such a day gets the degraded notice, and the backtest figures beside it are marked
 * as measured with complete inputs.
 */
export function hasInputGaps(run: ForecastRunInfo | undefined): run is ForecastRunInfo {
  return run !== undefined && (run.degraded === true || run.served_model === 'baseline_week')
}

const HOUR_START = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?[+-]\d{2}:\d{2}$/

/**
 * When the newest load value the forecast could use ended, if it ended before the cutoff:
 * "03:00 (UTC+1) on Thu 19 Nov 2026". Null when the newest hour before the cutoff was present
 * (no cutoff_hour_missing), and for runs that do not name it (last_load_ts null or missing).
 */
export function loadMissingAfter(run: ForecastRunInfo): string | null {
  const start = run.last_load_ts
  if (
    typeof start !== 'string' ||
    !HOUR_START.test(start) ||
    !(run.degraded_checks ?? []).includes('cutoff_hour_missing')
  ) {
    return null
  }
  const end = hourEndBerlin(start)
  if (end === null) {
    return null
  }
  return `${wallClock(end)} (${offsetLabel(end)}) on ${dayShort(localDay(end))}`
}

/**
 * The forecast the model run serves: the baseline when the pipeline did not use LightGBM
 * for the day (served_model baseline_week), otherwise LightGBM, also for runs stored before
 * served_model was recorded.
 */
export function servedForecast(run: ForecastRunInfo | undefined): ForecastKey {
  return run?.served_model === 'baseline_week' ? 'baseline_week' : 'lightgbm'
}
