import { screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'

import type { ForecastDay, ForecastRunInfo } from '../api/client'
import { mockFetch, renderApp, wholeText } from '../test/api'
import type { Handler } from '../test/api'
import * as fx from '../test/fixtures'

vi.mock('../charts/Chart', () => ({
  Chart: ({ label, children }: { label: string; children?: ReactNode }) => (
    <figure role="img" aria-label={label}>
      {children}
    </figure>
  ),
}))

function serve(backtest: Handler, day: ForecastDay = fx.forecast('2026-11-21', false)) {
  mockFetch({
    '/api/v1/status': () => ({ body: fx.status() }),
    '/api/v1/series': () => ({ body: fx.catalog() }),
    '/api/v1/forecasts/days': () => ({ body: { days: fx.DAYS, limit: 400 } }),
    '/api/v1/forecasts': () => ({ body: day }),
    '/api/v1/backtest/metrics': backtest,
    '/api/v1/actuals': (url) => ({
      body: fx.actuals((url.searchParams.get('series') ?? '').split(',')),
    }),
  })
}

describe('Key figures next to the forecast peak', () => {
  it('holds their place without values while the backtest loads', async () => {
    serve(() => new Promise<never>(() => undefined))
    const { container } = renderApp()
    await screen.findByText(wholeText('62.7 GW at 23:00'))
    const band = container.querySelector('.key-figures')
    expect(band).toHaveClass('key-figures-pending')
    expect(band).toHaveAttribute('aria-hidden', 'true')
    expect(band).not.toHaveTextContent('%')
    expect(screen.queryByRole('definition')).toBeNull()
  })

  it('leaves no space for them when the backtest fails', async () => {
    serve(() => ({ status: 500, body: { detail: 'broken' } }))
    const { container } = renderApp()
    await screen.findByText(/Could not load the backtest/)
    await waitFor(() => {
      expect(container.querySelector('.forecast-hero')).not.toBeNull()
    })
    expect(container.querySelector('.key-figures')).toBeNull()
  })
})

const CAVEAT =
  'The backtest assumes complete inputs; this forecast had missing inputs (see the notice below).'

function withRun(run: Partial<ForecastRunInfo>): ForecastDay {
  const day = fx.forecast('2026-11-21', false)
  day.runs = {
    lightgbm: {
      run_id: 'fc',
      issued_at: '2026-11-20T12:00:00+01:00',
      created_at: '2026-11-20T20:05:00+01:00',
      ...run,
    },
  }
  return day
}

describe('Backtest MAPE beside a forecast with missing inputs', () => {
  it.each([
    [
      'a stall with the baseline served',
      {
        degraded: true,
        degraded_checks: ['cutoff_hour_missing', 'lag_1d'],
        served_model: 'baseline_week',
        last_load_ts: '2026-11-20T01:00:00+01:00',
      },
    ],
    [
      'the baseline served without a stall',
      {
        degraded: true,
        degraded_checks: ['lag_14d'],
        served_model: 'baseline_week',
        last_load_ts: '2026-11-20T09:00:00+01:00',
      },
    ],
    [
      'the baseline served without an assessment',
      { degraded: null, served_model: 'baseline_week' },
    ],
    [
      'a degraded LightGBM run',
      {
        degraded: true,
        degraded_checks: ['cutoff_hour_missing', 'lag_1d'],
        served_model: 'lightgbm',
      },
    ],
    ['a degraded run stored before served_model', { degraded: true, degraded_checks: ['lag_7d'] }],
  ] satisfies [string, Partial<ForecastRunInfo>][])('marks the values for %s', async (_, run) => {
    serve(() => ({ body: fx.backtest() }), withRun(run))
    const { container } = renderApp()
    await waitFor(() => {
      expect(container.querySelector('.key-figures dd')).toHaveTextContent('%')
    })
    const band = container.querySelector('.key-figures')
    expect(band).toHaveTextContent(`Backtest MAPE`)
    expect(band?.querySelector('.key-figures-caveat')).toHaveTextContent(CAVEAT)
  })

  it.each([
    ['a complete forecast', { degraded: false, degraded_checks: [], served_model: 'lightgbm' }],
    ['a run without an assessment', { degraded: null, degraded_checks: null }],
    ['a run of the fixture without a model run', null],
  ] satisfies [string, Partial<ForecastRunInfo> | null][])(
    'leaves the values unmarked for %s',
    async (_, run) => {
      serve(
        () => ({ body: fx.backtest() }),
        run === null ? fx.forecast('2026-11-21', false) : withRun(run),
      )
      const { container } = renderApp()
      await waitFor(() => {
        expect(container.querySelector('.key-figures dd')).toHaveTextContent('%')
      })
      expect(container.querySelector('.key-figures-caveat')).toBeNull()
      expect(screen.queryByText(CAVEAT)).toBeNull()
    },
  )
})

describe('Key figures for the day type of the shown day', () => {
  /** The unit fixture with figures for every day type and all three forecasts. */
  function byDayType() {
    const backtest = fx.backtest()
    const scopes = (level: number) => ({
      overall: [{ scope_value: 'all', mae: 1, mape: level, n: 100 }],
      day_type: [
        { scope_value: 'workday', mae: 1, mape: level - 0.3, n: 60 },
        { scope_value: 'saturday', mae: 1, mape: level + 0.1, n: 20 },
        { scope_value: 'sunday_holiday', mae: 1, mape: level + 0.9, n: 20 },
      ],
    })
    backtest.metrics = { lightgbm: scopes(3), baseline_week: scopes(5.3), tso: scopes(3.9) }
    return backtest
  }

  function dayOf(date: string, dayType: ForecastDay['day_type']): ForecastDay {
    return { ...fx.forecast(date, false), day_type: dayType }
  }

  async function figures() {
    await waitFor(() => {
      expect(document.querySelector('.key-figures dd')).toHaveTextContent('%')
    })
    const band = document.querySelector('.key-figures')
    return {
      label: band?.querySelector('.key-figures-label')?.textContent,
      values: [...(band?.querySelectorAll('dd') ?? [])].map((dd) => dd.textContent),
    }
  }

  it.each([
    ['a workday', '2026-11-20', 'workday', 'workdays', ['2.7 %', '5.0 %', '3.6 %']],
    ['a Saturday', '2026-11-21', 'saturday', 'Saturdays', ['3.1 %', '5.4 %', '4.0 %']],
    [
      'a Sunday',
      '2026-11-22',
      'sunday_holiday',
      'Sundays and holidays',
      ['3.9 %', '6.2 %', '4.8 %'],
    ],
    [
      'a holiday on a weekday',
      '2026-12-25',
      'sunday_holiday',
      'Sundays and holidays',
      ['3.9 %', '6.2 %', '4.8 %'],
    ],
  ] as const)('shows the figures of %s', async (_, date, dayType, label, values) => {
    serve(() => ({ body: byDayType() }), dayOf(date, dayType))
    renderApp()
    expect(await figures()).toEqual({
      label: `Backtest MAPE, ${label}`,
      values: values.map((v) => v.replace(' ', '\u00a0')),
    })
  })

  it('shows all days when the API names no day type', async () => {
    serve(() => ({ body: byDayType() }), dayOf('2026-11-22', null))
    renderApp()
    expect(await figures()).toEqual({
      label: 'Backtest MAPE, all days',
      values: ['3.0\u00a0%', '5.3\u00a0%', '3.9\u00a0%'],
    })
  })

  it('shows all days for every forecast when the backtest lacks the day type for one', async () => {
    // An older backtest without the scope, or one forecast without figures for the day type.
    const backtest = byDayType()
    const tso = backtest.metrics.tso
    if (tso) {
      tso.day_type = (tso.day_type ?? []).filter((m) => m.scope_value !== 'sunday_holiday')
    }
    serve(() => ({ body: backtest }), dayOf('2026-11-22', 'sunday_holiday'))
    renderApp()
    expect(await figures()).toEqual({
      label: 'Backtest MAPE, all days',
      values: ['3.0\u00a0%', '5.3\u00a0%', '3.9\u00a0%'],
    })
  })
})
