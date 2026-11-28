import { isApiError, isNoData } from '../api/client'
import { dayShort } from '../lib/time'

export const NO_DATA_TITLE = 'No data yet.'
export const NO_DATA_BODY =
  'The pipeline loads the full history on its first start; check back later.'
export const NO_DATA = `${NO_DATA_TITLE} ${NO_DATA_BODY}`
export const SNAPSHOT_FALLBACK =
  'A newer data snapshot could not be read; showing the previous one.'
export const NO_FORECAST =
  'No forecast yet. The first forecast follows after 12:00 (Europe/Berlin) once the history is loaded.'
export const NO_BACKTEST = 'No backtest yet. It runs once enough history is loaded.'

export function noForecastFor(day: string): string {
  return `No forecast for ${dayShort(day)}.`
}

export function describeError(error: unknown): string {
  if (isApiError(error)) {
    return `the server answered with HTTP ${String(error.status)} (${error.message})`
  }
  return 'the server could not be reached'
}

/** A failure rather than a data state such as the first start or a known 404 text. */
export function isFailure(error: unknown, notFound?: string): boolean {
  return !isNoData(error) && !(notFound !== undefined && isApiError(error, 404))
}
