import {
  backtest,
  backtestWithSpread,
  errorDistribution as spreadFixture,
  forecast,
} from '../test/fixtures'
import { formatGW, formatPercent, formatPrice, toGW } from './format'
import {
  actualPeakFigure,
  backtestDays,
  dayErrors,
  errorDistribution,
  findMetric,
  formatBias,
  hasErrorDistribution,
  spreadCaveat,
  spreadSentence,
  forecastPeak,
  hasActuals,
  headline,
  mapeByHour,
  methodSentence,
  tsoHoursSentence,
} from './metrics'

describe('format', () => {
  it('converts MWh per hour to GW', () => {
    expect(toGW(68_400)).toBe(68.4)
    expect(formatGW(68_449)).toBe('68.4 GW')
    expect(formatGW(1312, 2)).toBe('1.31 GW')
    expect(formatPercent(2.345)).toBe('2.3\u00a0%')
    expect(formatPrice(-5.5)).toBe('-5.50 EUR/MWh')
  })
})

describe('dayErrors', () => {
  it('scores like the backtest: shared hours for the model and baseline, SMARD on its subset', () => {
    const points = [
      { ts: 'a', lightgbm: 110, baseline_week: 90, tso: 100, actual: 100 },
      { ts: 'b', lightgbm: 190, baseline_week: 200, tso: null, actual: 200 },
      { ts: 'c', lightgbm: 50, baseline_week: null, tso: 50, actual: 60 },
      { ts: 'd', lightgbm: 50, baseline_week: 50, tso: 50, actual: null },
      { ts: 'e', lightgbm: 50, baseline_week: 50, tso: 50, actual: 0 },
    ]
    const errors = dayErrors(points)
    expect(errors.lightgbm?.hours).toBe(2)
    expect(errors.lightgbm?.mape).toBeCloseTo(7.5)
    expect(errors.baseline_week?.mape).toBeCloseTo(5)
    expect(errors.tso).toEqual({ mape: 0, hours: 1 })
  })

  it('returns null without actuals', () => {
    const points = forecast('2026-11-21', false).points
    expect(dayErrors(points)).toEqual({ lightgbm: null, baseline_week: null, tso: null })
    expect(hasActuals(points)).toBe(false)
    expect(hasActuals(forecast('2026-11-20').points)).toBe(true)
  })

  it('scores the baseline and SMARD on a day without LightGBM values', () => {
    const points = [
      { ts: 'a', lightgbm: null, baseline_week: 90, tso: 100, actual: 100 },
      { ts: 'b', lightgbm: null, baseline_week: 110, tso: null, actual: 100 },
      { ts: 'c', lightgbm: null, baseline_week: null, tso: 100, actual: 100 },
    ]
    const errors = dayErrors(points)
    expect(errors.lightgbm).toBeNull()
    expect(errors.baseline_week).toEqual({ mape: expect.closeTo(10) as number, hours: 2 })
    expect(errors.tso).toEqual({ mape: 0, hours: 1 })
  })
})

describe('headline', () => {
  it('names the LightGBM peak with its local hour', () => {
    const day = forecast('2026-11-20')
    expect(forecastPeak(day.points)).toEqual({
      value: 61_500 * 1.02,
      ts: '2026-11-20T23:00:00+01:00',
    })
    expect(headline('2026-11-20', day.points)).toBe(
      'Forecast peak for Friday 20 November: 62.7 GW at 23:00',
    )
  })

  it('keeps the first of equal peaks and names the repeated 02:00 with its offset', () => {
    const points = forecast('2026-10-25').points.map((p, i) => ({
      ...p,
      lightgbm: i === 2 || i === 3 ? 70_000 : 40_000,
    }))
    expect(forecastPeak(points)?.ts).toBe('2026-10-25T02:00:00+02:00')
    expect(headline('2026-10-25', points)).toBe(
      'Forecast peak for Sunday 25 October: 70.0 GW at 02:00 (UTC+2)',
    )
    const later = points.map((p, i) => ({ ...p, lightgbm: i === 3 ? 71_000 : p.lightgbm }))
    expect(headline('2026-10-25', later)).toBe(
      'Forecast peak for Sunday 25 October: 71.0 GW at 02:00 (UTC+1)',
    )
    const evening = points.map((p, i) => ({ ...p, lightgbm: i === 20 ? 80_000 : p.lightgbm }))
    expect(headline('2026-10-25', evening)).toBe(
      'Forecast peak for Sunday 25 October: 80.0 GW at 19:00',
    )
  })

  it('falls back when the model has no values', () => {
    const points = forecast('2026-11-20').points.map((p) => ({ ...p, lightgbm: null }))
    expect(headline('2026-11-20', points)).toBe('No model forecast for Friday 20 November')
  })

  it('names the baseline peak when the baseline is served', () => {
    const points = forecast('2026-11-20').points.map((p, i) => ({
      ...p,
      lightgbm: null,
      baseline_week: i === 18 ? 66_000 : 50_000,
    }))
    expect(headline('2026-11-20', points, 'baseline_week')).toBe(
      'Baseline peak for Friday 20 November: 66.0 GW at 18:00',
    )
  })
})

describe('actual peak', () => {
  it('names the highest actual load with its local hour on a complete day', () => {
    const points = forecast('2026-11-19').points.map((p, i) => ({
      ...p,
      actual: i === 11 ? 75_900 : 60_000,
    }))
    expect(actualPeakFigure(points)).toBe('75.9 GW at 11:00')
  })

  it('names the repeated 02:00 with its offset', () => {
    const points = forecast('2026-10-25').points.map((p, i) => ({
      ...p,
      actual: i === 3 ? 70_000 : 40_000,
    }))
    expect(actualPeakFigure(points)).toBe('70.0 GW at 02:00 (UTC+1)')
  })

  it('has no peak while an hour of the day has no actual', () => {
    const points = forecast('2026-11-19').points.map((p, i) => ({
      ...p,
      actual: i === 23 ? null : p.actual,
    }))
    expect(actualPeakFigure(points)).toBeNull()
    expect(actualPeakFigure(forecast('2026-11-21', false).points)).toBeNull()
    expect(actualPeakFigure([])).toBeNull()
  })
})

describe('backtest helpers', () => {
  it('finds metrics and orders hours numerically', () => {
    const data = backtest()
    expect(findMetric(data, 'lightgbm', 'overall', 'all')?.mape).toBe(2.4)
    expect(findMetric(data, 'tso', 'overall', 'all')).toBeUndefined()
    const hours = mapeByHour(data, 'lightgbm')
    expect(hours).toHaveLength(24)
    expect(hours[2]).toBeCloseTo(1.4)
    expect(hours[10]).toBeCloseTo(3.4)
    expect(hours[0]).toBeNull()
    expect(mapeByHour(data, 'tso').every((v) => v === null)).toBe(true)
  })
})

describe('backtest sentences', () => {
  it('builds the method from the config', () => {
    expect(methodSentence(backtest())).toBe(
      'Delivery days from 6 Jan 2025 to 15 Nov 2026 are forecast at 12:00 (Europe/Berlin) ' +
        'on the day before, using only hours that ended by 10:00 and assuming all of them ' +
        'had been published by 12:00. The model is retrained every 7 days on all earlier ' +
        'complete days.',
    )
  })

  it('leaves out parts whose config keys are missing or invalid', () => {
    const data = {
      ...backtest(),
      config: { retrain_every: 'weekly', feature_cutoff_hours_before_origin: 20 },
    }
    expect(methodSentence(data)).toBe(
      'Delivery days from 6 Jan 2025 to 15 Nov 2026 are forecast at 12:00 (Europe/Berlin) ' +
        'on the day before, assuming every input was available at that time. The model is ' +
        'retrained regularly on all earlier complete days.',
    )
    expect(methodSentence({ ...backtest(), config: { retrain_every: 1 } })).toContain(
      'retrained every 1 day on',
    )
  })

  it('compares the three forecasts on the SMARD hours when scored', () => {
    expect(tsoHoursSentence(backtest())).toBeNull()
    const data = backtest()
    const metric = (mape: number, n = 15_998) => [{ scope_value: 'all', mae: 1, mape, n }]
    data.metrics.lightgbm = { ...data.metrics.lightgbm, overall_tso_hours: metric(2.38) }
    data.metrics.baseline_week = { ...data.metrics.baseline_week, overall_tso_hours: metric(5.81) }
    data.metrics.tso = { overall: metric(2.77) }
    expect(tsoHoursSentence(data)).toBe(
      'On the 15,998 hours that also have a SMARD forecast: LightGBM 2.4\u00a0%, baseline 5.8\u00a0%, SMARD forecast 2.8\u00a0%.',
    )
  })
})

describe('error spread', () => {
  it('formats the bias in whole MW with its sign and none for zero', () => {
    expect(formatBias(34.8)).toBe('+35')
    expect(formatBias(-1234.4)).toBe('-1,234')
    expect(formatBias(-0.4)).toBe('0')
    expect(formatBias(0)).toBe('0')
  })

  it('tells a run without a distribution from one with it', () => {
    expect(hasErrorDistribution(backtest())).toBe(false)
    expect(hasErrorDistribution({ ...backtest(), error_distribution: null })).toBe(false)
    expect(hasErrorDistribution(backtestWithSpread())).toBe(true)
    expect(errorDistribution(backtest(), 'lightgbm')).toBeUndefined()
    expect(errorDistribution(backtestWithSpread(), 'tso')?.p95_abs_error_mwh).toBe(5530.9)
  })

  it('reads the margin, the misses and the lean of the model', () => {
    expect(spreadSentence(backtestWithSpread())).toBe(
      'In 19 hours out of 20 the LightGBM model was within 4.13 GW of the actual load, so allow about ' +
        'that margin either way when you use it as a reference. Its largest miss was 11.31 GW. ' +
        'On average it ran 35 MW too high, 3\u00a0% of its typical miss of 1.20 GW.',
    )
  })

  it('gives the lean as a share of the typical miss, in either direction', () => {
    const lean = (bias: number, mae?: number) => {
      const data = backtestWithSpread()
      const lightgbm = { ...spreadFixture().lightgbm, bias_mwh: bias }
      const metrics =
        mae === undefined
          ? {}
          : { lightgbm: { overall: [{ scope_value: 'all', mae, mape: 3, n: 8760 }] } }
      return spreadSentence({ ...data, metrics, error_distribution: { lightgbm } })
    }
    // The figures of the backtest report: bias 34.8 and MAE 1,611.5 MWh per hour.
    expect(lean(34.8, 1611.47)).toMatch(
      /On average it ran 35 MW too high, 2\u00a0% of its typical miss of 1\.61 GW\.$/,
    )
    expect(lean(-300, 1200)).toMatch(
      /On average it ran 300 MW too low, 25\u00a0% of its typical miss of 1\.20 GW\.$/,
    )
    expect(lean(0.3, 1200)).toMatch(/On average it ran neither high nor low\.$/)
    expect(lean(50)).toMatch(/On average it ran 50 MW too high\.$/)
    expect(lean(50, 0)).toMatch(/On average it ran 50 MW too high\.$/)
  })

  it('has no sentence without a model distribution', () => {
    expect(spreadSentence(backtest())).toBeNull()
    const tsoOnly = { ...backtestWithSpread(), error_distribution: { tso: spreadFixture().tso } }
    expect(spreadSentence(tsoOnly)).toBeNull()
  })

  it('names the backtest period, as a year only when it is one', () => {
    expect(backtestDays(backtestWithSpread())).toBe(365)
    expect(spreadCaveat(backtestWithSpread())).toBe(
      'These figures cover one backtest year. The LightGBM model has no weather input, so a ' +
        'change in the weather after the cutoff is not anticipated, and holidays of single ' +
        'states are not modelled, so such days are forecast as ordinary workdays.',
    )
    const short = { ...backtest(), first_day: '2026-11-01', last_day: '2026-11-30' }
    expect(spreadCaveat(short)).toMatch(/^These figures cover 30 backtest days\. /)
    const one = { ...backtest(), first_day: '2026-11-30', last_day: '2026-11-30' }
    expect(spreadCaveat(one)).toMatch(/^These figures cover 1 backtest day\. /)
    const leap = { ...backtest(), first_day: '2023-11-20', last_day: '2024-11-19' }
    expect(spreadCaveat(leap)).toMatch(/^These figures cover one backtest year\. /)
  })
})
