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
