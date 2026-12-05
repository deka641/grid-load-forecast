import { screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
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

/**
 * The stylesheet sets the headline figure in the ink colour instead of the model colour on a
 * day the baseline serves, keyed to this selector on the forecast section: the legend marks
 * LightGBM empty exactly on such days.
 */
const SERVED_BASELINE = '.section:has(.legend-item.is-empty > .stroke-lightgbm)'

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

async function figureSection(day: ForecastDay) {
  serve(day)
  renderApp()
  const figure = await screen.findByText(/^Baseline peak for|^Forecast peak for/)
  const section = figure.closest('.section')
  expect(section).not.toBeNull()
  expect(section?.querySelector('.headline-figure')).not.toBeNull()
  return section
}

describe('Headline colour by the served forecast', () => {
  it('keys the colour rule to the selector checked here', () => {
    const styles = readFileSync(resolve(import.meta.dirname, 'styles.css'), 'utf8')
    expect(styles).toContain(`${SERVED_BASELINE} .headline-figure {`)
  })

  it('marks the forecast section of a day the baseline serves', async () => {
    const day = fx.forecast('2026-11-21', false)
    for (const point of day.points) {
      point.lightgbm = null
    }
    day.runs = { lightgbm: run('baseline_week') }
    const section = await figureSection(day)
    expect(section?.matches(SERVED_BASELINE)).toBe(true)
  })

  it('leaves the model colour on a day LightGBM serves', async () => {
    const day = fx.forecast('2026-11-21', false)
    day.runs = { lightgbm: run('lightgbm') }
    const section = await figureSection(day)
    expect(section?.matches(SERVED_BASELINE)).toBe(false)
  })
})
