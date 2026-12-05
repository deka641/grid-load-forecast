import { screen } from '@testing-library/react'
import type { ReactNode } from 'react'

import type { ForecastDay } from './api/client'
import { mockFetch, renderApp } from './test/api'
import * as fx from './test/fixtures'

vi.mock('./charts/Chart', () => ({
  Chart: ({ label, children }: { label: string; children?: ReactNode }) => (
    <figure role="img" aria-label={label}>
      {children}
    </figure>
  ),
}))

function serve(day: ForecastDay) {
  mockFetch({
    '/api/v1/status': () => ({ body: fx.status() }),
    '/api/v1/series': () => ({ body: fx.catalog() }),
    '/api/v1/forecasts/days': () => ({ body: { days: fx.DAYS, limit: 400 } }),
    '/api/v1/forecasts': () => ({ body: day }),
    '/api/v1/backtest/metrics': () => ({ body: fx.backtest() }),
    '/api/v1/actuals': (url) => ({
      body: fx.actuals((url.searchParams.get('series') ?? '').split(',')),
    }),
  })
}

function run(servedModel: 'lightgbm' | 'baseline_week'): ForecastDay['runs'][string] {
  return {
    run_id: 'fc',
    issued_at: '2026-11-20T12:00:00+01:00',
    created_at: '2026-11-20T12:05:00+01:00',
    degraded: servedModel === 'baseline_week',
    degraded_checks: servedModel === 'baseline_week' ? ['lag_1d'] : [],
    served_model: servedModel,
  }
}

async function headlineFigure(day: ForecastDay) {
  serve(day)
  const { container } = renderApp()
  await screen.findByText(/^Baseline peak for|^Forecast peak for/)
  const figure = container.querySelector('.headline-figure')
  expect(figure).not.toBeNull()
  return figure
}

describe('Headline colour by the served forecast', () => {
  it('marks the figure of a day the baseline serves', async () => {
    const day = fx.forecast('2026-11-21', false)
    for (const point of day.points) {
      point.lightgbm = null
    }
    day.runs = { lightgbm: run('baseline_week') }
    expect(await headlineFigure(day)).toHaveClass('is-baseline')
  })

  it('leaves the figure of a day LightGBM serves in the model colour', async () => {
    const day = fx.forecast('2026-11-21', false)
    day.runs = { lightgbm: run('lightgbm') }
    expect(await headlineFigure(day)).not.toHaveClass('is-baseline')
  })
})
