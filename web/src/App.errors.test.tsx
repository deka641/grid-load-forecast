import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'

import { NO_DATA, NO_FORECAST } from './components/messages'
import { mockFetch, renderApp } from './test/api'
import type { Handler } from './test/api'
import * as fx from './test/fixtures'

vi.mock('./charts/Chart', () => ({
  Chart: ({ label, children }: { label: string; children?: ReactNode }) => (
    <figure role="img" aria-label={label}>
      {children}
    </figure>
  ),
}))

const ok = (body: unknown) => () => ({ body })
const fail =
  (status: number, detail = 'the snapshot could not be read') =>
  () => ({ status, body: { detail } })

function routes(overrides: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    '/api/v1/status': ok(fx.status()),
    '/api/v1/series': ok(fx.catalog()),
    '/api/v1/forecasts/days': ok({ days: fx.DAYS, limit: 400 }),
    '/api/v1/forecasts': (url) => ({
      body: fx.forecast(url.searchParams.get('delivery_day') ?? '2026-11-21'),
    }),
    '/api/v1/backtest/metrics': ok(fx.backtest()),
    '/api/v1/actuals': (url) => ({
      body: fx.actuals((url.searchParams.get('series') ?? '').split(',')),
    }),
    ...overrides,
  }
}

describe('One failure behind several sections', () => {
  it('shows a single notice with a single Retry that reloads every failed section', async () => {
    let healthy = false
    const snapshot =
      (good: Handler): Handler =>
      (url) =>
        healthy ? good(url) : fail(500)()
    const { calls } = mockFetch(
      routes({
        '/api/v1/forecasts': snapshot((url) => ({
          body: fx.forecast(url.searchParams.get('delivery_day') ?? '2026-11-21'),
        })),
        '/api/v1/backtest/metrics': snapshot(ok(fx.backtest())),
        '/api/v1/actuals': snapshot((url) => ({
          body: fx.actuals((url.searchParams.get('series') ?? '').split(',')),
        })),
      }),
    )
    renderApp()

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Could not load the forecast, the backtest and the generation data: the server answered with HTTP 500 (the snapshot could not be read).',
      )
    })
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1)
    // The sections keep their titles, so the page still shows its structure.
    expect(screen.getByRole('heading', { name: 'How accurate is it?' })).toBeInTheDocument()

    healthy = true
    const count = (path: string) => calls.filter((u) => u.pathname === path).length
    const before = ['/api/v1/forecasts', '/api/v1/backtest/metrics', '/api/v1/actuals'].map(count)
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText(/^Forecast peak for/)).toBeInTheDocument()
    expect(await screen.findByRole('table', { name: /Backtest errors/ })).toBeInTheDocument()
    expect(await screen.findByRole('table', { name: /Average generation/ })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    ;['/api/v1/forecasts', '/api/v1/backtest/metrics', '/api/v1/actuals'].forEach((path, i) => {
      expect(count(path)).toBeGreaterThan(before[i] ?? 0)
    })
  })

  it('moves focus to the heading of the retried section once the data arrives', async () => {
    let healthy = false
    const snapshot =
      (good: Handler): Handler =>
      (url) =>
        healthy ? good(url) : fail(500)()
    mockFetch(
      routes({
        '/api/v1/forecasts': snapshot((url) => ({
          body: fx.forecast(url.searchParams.get('delivery_day') ?? '2026-11-21'),
        })),
        '/api/v1/backtest/metrics': snapshot(ok(fx.backtest())),
      }),
    )
    renderApp()
    const retry = within(await screen.findByRole('alert')).getByRole('button', { name: 'Retry' })
    retry.focus()
    healthy = true
    fireEvent.click(retry)
    expect(await screen.findByText(/^Forecast peak for/)).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull()
    })
    const heading = document.getElementById('forecast-title')
    expect(document.activeElement).toBe(heading)
    expect(heading).toHaveAttribute('tabindex', '-1')
  })

  it('moves focus to the heading of a section retried on its own', async () => {
    let healthy = false
    mockFetch(
      routes({
        '/api/v1/backtest/metrics': () => (healthy ? ok(fx.backtest())() : fail(500)()),
      }),
    )
    renderApp()
    const retry = within(await screen.findByRole('alert')).getByRole('button', { name: 'Retry' })
    retry.focus()
    healthy = true
    fireEvent.click(retry)
    expect(await screen.findByRole('table', { name: /Backtest errors/ })).toBeInTheDocument()
    await waitFor(() => {
      expect(document.activeElement).toBe(document.getElementById('backtest-title'))
    })
  })

  it('covers the list of forecast days in the shared notice and its single Retry', async () => {
    let healthy = false
    const snapshot =
      (good: Handler): Handler =>
      (url) =>
        healthy ? good(url) : fail(500)()
    const { calls } = mockFetch(
      routes({
        '/api/v1/forecasts/days': snapshot(ok({ days: fx.DAYS, limit: 400 })),
        '/api/v1/forecasts': snapshot((url) => ({
          body: fx.forecast(url.searchParams.get('delivery_day') ?? '2026-11-21'),
        })),
        '/api/v1/backtest/metrics': snapshot(ok(fx.backtest())),
      }),
    )
    renderApp()

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Could not load the forecast, the list of forecast days and the backtest: the server answered with HTTP 500 (the snapshot could not be read).',
      )
    })
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1)
    expect(
      screen.getByText('The list of forecast days could not be loaded; see the notice above.'),
    ).toBeInTheDocument()

    healthy = true
    const paths = ['/api/v1/forecasts/days', '/api/v1/forecasts', '/api/v1/backtest/metrics']
    const count = (path: string) => calls.filter((u) => u.pathname === path).length
    const before = paths.map(count)
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText(/^Forecast peak for/)).toBeInTheDocument()
    expect(await screen.findByRole('table', { name: /Backtest errors/ })).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.queryByText(/list of forecast days could not be loaded/)).toBeNull()
    })
    expect(screen.queryByRole('alert')).toBeNull()
    paths.forEach((path, i) => {
      expect(count(path)).toBeGreaterThan(before[i] ?? 0)
    })
  })

  it('keeps a failing list of forecast days alone in its own note', async () => {
    mockFetch(routes({ '/api/v1/forecasts/days': fail(500) }))
    renderApp()
    expect(await screen.findByText(/^Forecast peak for/)).toBeInTheDocument()
    const note = await screen.findByText(/The list of forecast days could not be loaded\./)
    expect(within(note).getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps separate notices when the sections fail for different reasons', async () => {
    mockFetch(
      routes({
        '/api/v1/forecasts': fail(500, 'one reason'),
        '/api/v1/backtest/metrics': fail(502, 'another reason'),
      }),
    )
    renderApp()
    await waitFor(() => {
      expect(screen.getAllByRole('alert')).toHaveLength(2)
    })
    expect(screen.getByText(/Could not load the forecast: .*HTTP 500/)).toBeInTheDocument()
    expect(screen.getByText(/Could not load the backtest: .*HTTP 502/)).toBeInTheDocument()
  })

  it('keeps a single failing section in its own notice', async () => {
    mockFetch(routes({ '/api/v1/backtest/metrics': fail(500) }))
    renderApp()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(
      'Could not load the backtest: the server answered with HTTP 500 (the snapshot could not be read).',
    )
    expect(await screen.findByText(/^Forecast peak for/)).toBeInTheDocument()
  })

  it.each([
    ['a 404', fail(404, 'none'), NO_FORECAST],
    [
      'the first-start 503',
      fail(503, 'no data snapshot is available yet; the pipeline has not published one'),
      NO_DATA,
    ],
  ])(
    'keeps %s in its own section next to a failure shared by two others',
    async (_name, forecast, text) => {
      mockFetch(
        routes({
          '/api/v1/forecasts': forecast,
          '/api/v1/backtest/metrics': fail(500),
          '/api/v1/actuals': fail(500),
        }),
      )
      renderApp()
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(
          'Could not load the backtest and the generation data: the server answered with HTTP 500 (the snapshot could not be read).',
        )
      })
      expect(screen.getAllByRole('alert')).toHaveLength(1)
      expect(screen.getByRole('alert')).not.toHaveTextContent('forecast')
      expect(screen.getByText(text)).toBeInTheDocument()
    },
  )

  it('does not merge data states such as 404 with a failure', async () => {
    mockFetch(
      routes({
        '/api/v1/forecasts': fail(404, 'none'),
        '/api/v1/backtest/metrics': fail(404, 'none'),
        '/api/v1/actuals': fail(500),
      }),
    )
    renderApp()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not load the generation data')
    expect(screen.getByText(/^No backtest yet/)).toBeInTheDocument()
  })
})
