import { act, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'

import type { BacktestMetrics } from '../api/client'
import { mockFetch, renderApp } from '../test/api'
import * as fx from '../test/fixtures'

vi.mock('../charts/Chart', () => ({
  Chart: ({ label, children }: { label: string; children?: ReactNode }) => (
    <figure role="img" aria-label={label}>
      {children}
    </figure>
  ),
}))

/** A ResizeObserver whose callbacks the test fires by hand. */
const observers: { callback: () => void; targets: Element[] }[] = []
class ManualResizeObserver {
  private readonly entry: { callback: () => void; targets: Element[] }
  constructor(callback: () => void) {
    this.entry = { callback, targets: [] }
    observers.push(this.entry)
  }
  observe(target: Element) {
    this.entry.targets.push(target)
  }
  unobserve() {
    return undefined
  }
  disconnect() {
    this.entry.targets = []
  }
}

function setWidths(element: Element, scroll: number, client: number) {
  Object.defineProperty(element, 'scrollWidth', { configurable: true, value: scroll })
  Object.defineProperty(element, 'clientWidth', { configurable: true, value: client })
}

function serve(backtestDelay?: Promise<never>, body: BacktestMetrics = fx.backtest()) {
  mockFetch({
    '/api/v1/status': () => ({ body: fx.status() }),
    '/api/v1/series': () => ({ body: fx.catalog() }),
    '/api/v1/forecasts/days': () => ({ body: { days: fx.DAYS, limit: 400 } }),
    '/api/v1/forecasts': () => ({ body: fx.forecast('2026-11-21', false) }),
    '/api/v1/backtest/metrics': () => backtestDelay ?? { body },
    '/api/v1/actuals': (url) => ({
      body: fx.actuals((url.searchParams.get('series') ?? '').split(',')),
    }),
  })
}

describe('Backtest table box', () => {
  beforeEach(() => {
    observers.length = 0
    vi.stubGlobal('ResizeObserver', ManualResizeObserver)
  })

  it('is a keyboard stop only while the table scrolls sideways', async () => {
    serve()
    renderApp()
    const table = await screen.findByRole('table', { name: /Backtest errors/ })
    const box = table.parentElement
    if (!box) {
      throw new Error('table without box')
    }
    // The table fits: no tab stop, no region.
    expect(box).not.toHaveAttribute('tabindex')
    expect(screen.queryByRole('region', { name: 'Backtest errors table' })).toBeNull()
    const watcher = observers.find((o) => o.targets.includes(box))
    expect(watcher?.targets).toContain(table)

    setWidths(box, 700, 500)
    act(() => {
      watcher?.callback()
    })
    expect(screen.getByRole('region', { name: 'Backtest errors table' })).toHaveAttribute(
      'tabindex',
      '0',
    )

    setWidths(box, 500, 500)
    act(() => {
      watcher?.callback()
    })
    expect(box).not.toHaveAttribute('tabindex')
    expect(box).not.toHaveAttribute('role')
  })

  it('reserves space for the section while it loads', async () => {
    serve(new Promise<never>(() => undefined))
    renderApp()
    const loading = await screen.findByText('Loading backtest')
    expect(loading.parentElement).toHaveClass('loading-backtest')
  })
})

describe('Backtest caveats', () => {
  it('names the bias in either direction', async () => {
    serve()
    renderApp()
    const note = await screen.findByText(/^The SMARD forecast is scored on its values/)
    expect(note).toHaveTextContent('may include revisions made after 12:00 on the day before.')
    expect(note).toHaveTextContent(
      "The model's inputs are the load values as stored today, including later corrections " +
        'it would not have had at the cutoff, which can favour the model.',
    )
  })
})

/** The fixture backtest without the metrics of one forecast. */
function without(model: string): BacktestMetrics {
  const base = fx.backtest()
  return {
    ...base,
    metrics: Object.fromEntries(Object.entries(base.metrics).filter(([key]) => key !== model)),
  }
}

/** The fixture backtest with SMARD forecast metrics added at the given MAE values. */
function withSmard(modelOnSmardHours: number, smard: number): BacktestMetrics {
  const base = fx.backtest()
  const metric = (mae: number) => [{ scope_value: 'all', mae, mape: 1, n: 16_000 }]
  return {
    ...base,
    metrics: {
      ...base.metrics,
      lightgbm: { ...base.metrics.lightgbm, overall_tso_hours: metric(modelOnSmardHours) },
      tso: { overall: metric(smard) },
    },
  }
}

describe('Backtest reading', () => {
  it('compares the model with the baseline when the run has no SMARD forecast', async () => {
    serve()
    renderApp()
    expect(
      await screen.findByText(
        'On average the LightGBM model misses an hour by 1.20 GW, 59 % less than the ' +
          'baseline (2.95 GW).',
      ),
    ).toBeInTheDocument()
  })

  it('compares the model with the SMARD forecast on the hours SMARD covers', async () => {
    serve(undefined, withSmard(1_250, 2_000))
    renderApp()
    expect(
      await screen.findByText(
        'On average the LightGBM model misses an hour by 1.20 GW, 59 % less than the ' +
          'baseline (2.95 GW), and 38 % less than the SMARD forecast (2.00 GW) on the hours ' +
          'SMARD covers (the model misses by 1.25 GW on those hours).',
      ),
    ).toBeInTheDocument()
  })

  it('names the model error on the SMARD hours only when it differs', async () => {
    serve(undefined, withSmard(1_200, 2_000))
    renderApp()
    expect(
      await screen.findByText(
        'On average the LightGBM model misses an hour by 1.20 GW, 59 % less than the ' +
          'baseline (2.95 GW), and 40 % less than the SMARD forecast (2.00 GW) on the hours ' +
          'SMARD covers.',
      ),
    ).toBeInTheDocument()
  })

  it('leaves out the baseline clause without a baseline result', async () => {
    serve(undefined, without('baseline_week'))
    renderApp()
    expect(
      await screen.findByText('On average the LightGBM model misses an hour by 1.20 GW.'),
    ).toBeInTheDocument()
  })

  it('gives no sentence without a model result', async () => {
    serve(undefined, without('lightgbm'))
    renderApp()
    await screen.findByText(/^Delivery days from/)
    expect(screen.queryByText(/^On average the LightGBM model/)).toBeNull()
  })

  it('says so when the model misses by more than a reference', async () => {
    serve(undefined, withSmard(2_500, 2_000))
    renderApp()
    expect(
      await screen.findByText(/25 % more than the SMARD forecast \(2\.00 GW\)/),
    ).toBeInTheDocument()
  })

  it('names an equal error as about the same', async () => {
    serve(undefined, withSmard(2_002, 2_000))
    renderApp()
    expect(
      await screen.findByText(/about the same as the SMARD forecast \(2\.00 GW\)/),
    ).toBeInTheDocument()
  })
})

describe('Backtest error spread', () => {
  it('shows bias, 95th percentile, largest miss and share above 5 % per forecast', async () => {
    serve(undefined, fx.backtestWithSpread())
    renderApp()
    const table = await screen.findByRole('table', { name: /^Error spread by forecast/ })
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['LightGBM', 'Baseline', 'SMARD forecast'])
    const cells = (label: string) =>
      within(within(table).getByRole('row', { name: new RegExp(`^${label}`) }))
        .getAllByRole('cell')
        .map((c) => c.textContent)
    expect(cells('Bias \\(MW\\)')).toEqual(['+35', '+3', '+201'])
    expect(cells('95\u00a0% of hours within')).toEqual(['4.13', '7.53', '5.53'])
    expect(cells('Largest miss')).toEqual(['11.31', '30.29', '11.26'])
    expect(cells('Hours more than 5\u00a0% off')).toEqual([
      '18.3\u00a0%',
      '40.2\u00a0%',
      '29.7\u00a0%',
    ])
    expect(
      screen.getByText(/^In 19 hours out of 20 the LightGBM model was within 4\.13 GW/),
    ).toBeInTheDocument()
    expect(screen.getByText(/These figures cover one backtest year\./)).toBeInTheDocument()
    // The main table keeps its own name.
    expect(screen.getByRole('table', { name: /^Backtest errors/ })).toBeInTheDocument()
  })

  it('marks a forecast without a distribution as not available', async () => {
    const data = fx.backtestWithSpread()
    const { lightgbm, baseline_week } = fx.errorDistribution()
    serve(undefined, { ...data, error_distribution: { lightgbm, baseline_week } })
    renderApp()
    const table = await screen.findByRole('table', { name: /^Error spread by forecast/ })
    const bias = within(table).getByRole('row', { name: /^Bias/ })
    expect(
      within(bias)
        .getAllByRole('cell')
        .map((c) => c.textContent),
    ).toEqual(['+35', '+3', 'n/a'])
  })

  it.each([
    // An API from before the field omits it.
    [
      'missing',
      Object.fromEntries(
        Object.entries(fx.backtest()).filter(([key]) => key !== 'error_distribution'),
      ) as BacktestMetrics,
    ],
    ['null', fx.backtest()],
  ])('says the spread follows with the next run when the field is %s', async (_, body) => {
    serve(undefined, body)
    renderApp()
    expect(
      await screen.findByText(
        'The stored backtest run predates the error spread; it appears with the next backtest run.',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByRole('table', { name: /^Error spread/ })).toBeNull()
    expect(screen.queryByText(/^In 19 hours out of 20/)).toBeNull()
  })

  it('shows the table without the reading when only the references have one', async () => {
    serve(undefined, {
      ...fx.backtestWithSpread(),
      error_distribution: { tso: fx.errorDistribution().tso },
    })
    renderApp()
    await screen.findByRole('table', { name: /^Error spread by forecast/ })
    expect(screen.queryByText(/^In 19 hours out of 20/)).toBeNull()
  })
})
