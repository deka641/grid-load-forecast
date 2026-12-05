import type {
  BacktestErrorDistribution,
  BacktestMetric,
  BacktestMetrics,
  ForecastDay,
  ForecastPoint,
} from '../api/client'
import { formatGW, formatPercent } from './format'
import { dayLong, dayPlain, hourLabels } from './time'

export type ForecastKey = 'lightgbm' | 'baseline_week' | 'tso'

export const MODELS: readonly { key: ForecastKey; label: string; short: string }[] = [
  { key: 'lightgbm', label: 'LightGBM model', short: 'LightGBM' },
  { key: 'baseline_week', label: 'Baseline (same hour last week)', short: 'Baseline' },
  { key: 'tso', label: 'SMARD forecast', short: 'SMARD forecast' },
]

export interface DayError {
  mape: number
  hours: number
}

export type DayErrors = Record<ForecastKey, DayError | null>

function score(points: readonly ForecastPoint[], key: ForecastKey): DayError | null {
  let sum = 0
  for (const point of points) {
    const actual = point.actual ?? 0
    sum += Math.abs((point[key] ?? 0) - actual) / Math.abs(actual)
  }
  return points.length === 0 ? null : { mape: (sum / points.length) * 100, hours: points.length }
}

/**
 * MAPE in percent for one delivery day, scored like the backtest (metrics_for in
 * src/gridload/forecast/backtest.py): LightGBM and the baseline on hours with an actual
 * and both predictions, the SMARD forecast on the subset of those with a SMARD value.
 * Hours with a zero actual are skipped because MAPE is undefined for them. On a day
 * without any LightGBM value (the baseline was served instead), the baseline and the
 * SMARD forecast are scored on the hours with an actual and a baseline value.
 */
export function dayErrors(points: readonly ForecastPoint[]): DayErrors {
  const withModel = points.some((p) => p.lightgbm !== null)
  const primary = points.filter(
    (p) =>
      p.actual !== null &&
      p.actual !== 0 &&
      (p.lightgbm !== null || !withModel) &&
      p.baseline_week !== null,
  )
  return {
    lightgbm: withModel ? score(primary, 'lightgbm') : null,
    baseline_week: score(primary, 'baseline_week'),
    tso: score(
      primary.filter((p) => p.tso !== null),
      'tso',
    ),
  }
}

export function hasActuals(points: readonly ForecastPoint[]): boolean {
  return points.some((p) => p.actual !== null)
}

export interface Peak {
  value: number
  ts: string
}

/** The highest value of the day of one forecast (LightGBM by default); the first one wins on ties. */
export function forecastPeak(
  points: readonly ForecastPoint[],
  key: ForecastKey | 'actual' = 'lightgbm',
): Peak | null {
  let peak: Peak | null = null
  for (const point of points) {
    const value = point[key]
    if (value !== null && (peak === null || value > peak.value)) {
      peak = { value, ts: point.ts }
    }
  }
  return peak
}

/** The peak value and its hour, "75.9 GW at 11:00"; a repeated hour is named with its offset. */
function peakFigure(points: readonly ForecastPoint[], peak: Peak): string {
  const at = hourLabels(points.map((p) => p.ts))[points.findIndex((p) => p.ts === peak.ts)] ?? ''
  return `${formatGW(peak.value)} at ${at}`
}

/**
 * The highest actual load of the day and its hour, or null unless every hour has an actual:
 * the maximum of a day still running, or of one with an unpublished hour, is no peak.
 */
export function actualPeakFigure(points: readonly ForecastPoint[]): string | null {
  if (points.length === 0 || points.some((p) => p.actual === null)) {
    return null
  }
  const peak = forecastPeak(points, 'actual')
  return peak === null ? null : peakFigure(points, peak)
}

export interface HeadlineParts {
  /** The sentence up to the colon, or the whole sentence when there is no figure. */
  lead: string
  /** The peak value and its hour, or null without a model forecast. */
  figure: string | null
}

/**
 * The headline names the peak of the served forecast: LightGBM, or the baseline when the
 * model run says LightGBM was not used for the day (served_model baseline_week).
 */
export function headlineParts(
  deliveryDay: string,
  points: readonly ForecastPoint[],
  served: ForecastKey = 'lightgbm',
): HeadlineParts {
  const peak = forecastPeak(points, served)
  const day = dayLong(deliveryDay)
  if (peak === null) {
    return { lead: `No model forecast for ${day}`, figure: null }
  }
  const lead =
    served === 'baseline_week' ? `Baseline peak for ${day}:` : `Forecast peak for ${day}:`
  return { lead, figure: peakFigure(points, peak) }
}

export function headline(
  deliveryDay: string,
  points: readonly ForecastPoint[],
  served: ForecastKey = 'lightgbm',
): string {
  const { lead, figure } = headlineParts(deliveryDay, points, served)
  return figure === null ? lead : `${lead} ${figure}`
}

export function findMetric(
  backtest: BacktestMetrics,
  model: ForecastKey,
  scope: string,
  scopeValue: string,
): BacktestMetric | undefined {
  return backtest.metrics[model]?.[scope]?.find((m) => m.scope_value === scopeValue)
}

export type DayType = NonNullable<ForecastDay['day_type']>

/** The day types of the backtest scope day_type, as named in the backtest report. */
export const DAY_TYPE_LABELS: Record<DayType, string> = {
  workday: 'workdays',
  saturday: 'Saturdays',
  sunday_holiday: 'Sundays and holidays',
}

export interface KeyFigureScope {
  /** Under the values: which days the figures cover. */
  label: string
  metrics: (BacktestMetric | undefined)[]
}

/**
 * The backtest MAPE of each forecast for the day type of the shown day (workday, Saturday, or
 * Sunday and nationwide holiday, from the server's calendar), so the margin to allow fits the
 * day. All days when the API does not name the day type or the backtest lacks the figure of a
 * forecast for it, as a run stored before the scope: the three values always share one scope.
 */
export function keyFigureScope(
  backtest: BacktestMetrics,
  dayType: DayType | null | undefined,
): KeyFigureScope {
  if (dayType !== null && dayType !== undefined) {
    const byType = MODELS.map((m) => findMetric(backtest, m.key, 'day_type', dayType))
    if (byType.every((metric) => metric !== undefined)) {
      return { label: `Backtest MAPE, ${DAY_TYPE_LABELS[dayType]}`, metrics: byType }
    }
  }
  return {
    label: 'Backtest MAPE, all days',
    metrics: MODELS.map((m) => findMetric(backtest, m.key, 'overall', 'all')),
  }
}

/** MAPE by local hour 0 to 23; missing hours are null. */
export function mapeByHour(backtest: BacktestMetrics, model: ForecastKey): (number | null)[] {
  const byHour = new Map<number, number>()
  for (const metric of backtest.metrics[model]?.hour ?? []) {
    byHour.set(Number(metric.scope_value), metric.mape)
  }
  return Array.from({ length: 24 }, (_, hour) => byHour.get(hour) ?? null)
}

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null
}

/**
 * The backtest method from the run config; parts whose keys are missing are left out. It
 * states that the backtest assumes every input arrived on time, as stored today.
 */
export function methodSentence(backtest: BacktestMetrics): string {
  const { config } = backtest
  const cutoff = config.feature_cutoff_hours_before_origin
  const cutoffHour =
    typeof cutoff === 'number' && Number.isInteger(cutoff) && cutoff >= 0 && cutoff <= 12
      ? 12 - cutoff
      : null
  const retrain = positiveInteger(config.retrain_every)
  const using =
    cutoffHour === null
      ? ', assuming every input was available at that time'
      : `, using only hours that ended by ${String(cutoffHour).padStart(2, '0')}:00 and ` +
        'assuming all of them had been published by 12:00'
  const first =
    `Delivery days from ${dayPlain(backtest.first_day)} to ${dayPlain(backtest.last_day)} ` +
    `are forecast at 12:00 (Europe/Berlin) on the day before${using}.`
  const second =
    retrain === null
      ? ' The model is retrained regularly on all earlier complete days.'
      : ` The model is retrained every ${String(retrain)} ${retrain === 1 ? 'day' : 'days'} on all earlier complete days.`
  return first + second
}

/** Comparison on the hours that also have a SMARD forecast, if the run scored it. */
export function tsoHoursSentence(backtest: BacktestMetrics): string | null {
  const model = findMetric(backtest, 'lightgbm', 'overall_tso_hours', 'all')
  const baseline = findMetric(backtest, 'baseline_week', 'overall_tso_hours', 'all')
  const tso = findMetric(backtest, 'tso', 'overall', 'all')
  if (!model || !baseline || !tso) {
    return null
  }
  return (
    `On the ${model.n.toLocaleString('en-GB')} hours that also have a SMARD forecast: ` +
    `LightGBM ${formatPercent(model.mape)}, baseline ${formatPercent(baseline.mape)}, ` +
    `SMARD forecast ${formatPercent(tso.mape)}.`
  )
}

/** The stored error distribution of one forecast; undefined if the run has none for it. */
export function errorDistribution(
  backtest: BacktestMetrics,
  model: ForecastKey,
): BacktestErrorDistribution | undefined {
  return backtest.error_distribution?.[model]
}

/** False for a run stored before the error distribution was recorded. */
export function hasErrorDistribution(backtest: BacktestMetrics): boolean {
  // Also false when the field is absent, as in a response of an API before it.
  return Boolean(backtest.error_distribution)
}

/** A mean signed error in whole MW (MWh per hour) with its sign, e.g. "+35"; zero has none. */
export function formatBias(mwh: number): string {
  const mw = Math.round(mwh)
  if (mw === 0) {
    return '0'
  }
  return `${mw > 0 ? '+' : '-'}${Math.abs(mw).toLocaleString('en-GB')}`
}

/** Number of delivery days in the backtest window, both ends included. */
export function backtestDays(backtest: BacktestMetrics): number {
  const span = Date.parse(backtest.last_day) - Date.parse(backtest.first_day)
  return Math.round(span / 86_400_000) + 1
}

/** The model's lean in words, as a share of its mean absolute error when known. */
function biasClause(bias: number, mae: number | undefined): string {
  const mw = Math.round(bias)
  if (mw === 0) {
    return 'On average it ran neither high nor low.'
  }
  const lean = `On average it ran ${Math.abs(mw).toLocaleString('en-GB')} MW too ${mw > 0 ? 'high' : 'low'}`
  if (mae === undefined || mae <= 0) {
    return `${lean}.`
  }
  const share = Math.round((100 * Math.abs(bias)) / mae)
  return `${lean}, ${String(share)}\u00a0% of its typical miss of ${formatGW(mae, 2)}.`
}

/**
 * The model's error spread in words: the margin to allow around it, its largest miss and its
 * lean; null without a stored distribution for the model.
 */
export function spreadSentence(backtest: BacktestMetrics): string | null {
  const spread = errorDistribution(backtest, 'lightgbm')
  if (!spread) {
    return null
  }
  const mae = findMetric(backtest, 'lightgbm', 'overall', 'all')?.mae
  return (
    `In 19 hours out of 20 the LightGBM model was within ${formatGW(spread.p95_abs_error_mwh, 2)} of ` +
    'the actual load, so allow about that margin either way when you use it as a reference. ' +
    `Its largest miss was ${formatGW(spread.max_abs_error_mwh, 2)}. ` +
    biasClause(spread.bias_mwh, mae)
  )
}

/** The limit of the figures: one backtest window, not a promise for the next one. */
export function spreadCaveat(backtest: BacktestMetrics): string {
  const days = backtestDays(backtest)
  const span =
    days === 365 || days === 366
      ? 'one backtest year'
      : `${days.toLocaleString('en-GB')} backtest ${days === 1 ? 'day' : 'days'}`
  return (
    `These figures cover ${span}. The LightGBM model has no weather input, so a change in ` +
    'the weather after the cutoff is not anticipated, and holidays of single states are not ' +
    'modelled, so such days are forecast as ordinary workdays.'
  )
}
