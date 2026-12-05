import { screen } from '@testing-library/react'
import type { ReactNode } from 'react'

import type { ForecastDay } from '../api/client'
import { mockFetch, renderApp } from '../test/api'
import * as fx from '../test/fixtures'

vi.mock('../charts/Chart', () => ({
  Chart: ({ label, children }: { label: string; children?: ReactNode }) => (
    <figure role="img" aria-label={label}>
      {children}
    </figure>
  ),
}))

type Run = ForecastDay['runs'][string]

function run(extra: Partial<Run>): Run {
  return {
    run_id: 'fc',
    issued_at: '2026-11-20T12:00:00+01:00',
    created_at: '2026-11-20T12:05:00+01:00',
    ...extra,
  }
}

function serve(day: ForecastDay, days: string[] = fx.DAYS, status = fx.status()) {
  mockFetch({
    '/api/v1/status': () => ({ body: status }),
    '/api/v1/series': () => ({ body: fx.catalog() }),
    '/api/v1/forecasts/days': () => ({ body: { days, limit: 400 } }),
    '/api/v1/forecasts': () => ({ body: day }),
    '/api/v1/backtest/metrics': () => ({ body: fx.backtest() }),
    '/api/v1/actuals': (url) => ({
      body: fx.actuals((url.searchParams.get('series') ?? '').split(',')),
    }),
  })
}

const NOTICE = /Computed with incomplete load data/

describe('Degraded forecast notice', () => {
  it('names the missing inputs of a degraded model run', async () => {
    const day = fx.forecast('2026-11-21', false)
    day.runs = {
      lightgbm: run({ degraded: true, degraded_checks: ['lag_7d', 'cutoff_hour_missing'] }),
      baseline_week: run({ degraded: null, degraded_checks: null }),
    }
    serve(day)
    renderApp()
    const title = await screen.findByText(NOTICE)
    const notice = title.closest('.notice')
    expect(notice).not.toBeNull()
    const items = [...(notice?.querySelectorAll('li') ?? [])].map((li) => li.textContent)
    expect(items).toEqual([
      'the load of the last hour before the cutoff (09:00 to 10:00 on the day before)',
      'for some hours, the load of the same hour seven days earlier',
    ])
    // Stored before served_model was recorded: the values are LightGBM's as computed.
    expect(notice).toHaveTextContent("The values are LightGBM's output as computed.")
    expect(notice).toHaveTextContent('do not apply to it')
    // lag_7d is a lag the model never lacks in training, so the consequence is stated.
    expect(notice).toHaveTextContent(
      'a lag or mean other than the load of the previous day was missing, which the model ' +
        'read as zero load, so the forecast is likely to come out too low in the hours concerned.',
    )
    expect(notice).not.toHaveTextContent('may come out too low')
    expect(notice).not.toHaveAttribute('role', 'alert')
  })

  it.each([[['cutoff_hour_missing', 'lag_1d']], [['coverage_168h']], [[]]])(
    'keeps the conditional for a run stored before 0.1.4 without such a check (%j)',
    async (checks) => {
      const day = fx.forecast('2026-11-21', false)
      day.runs = { lightgbm: run({ degraded: true, degraded_checks: checks }) }
      serve(day)
      renderApp()
      const notice = (await screen.findByText(NOTICE)).closest('.notice')
      expect(notice).toHaveTextContent("The values are LightGBM's output as computed.")
      expect(notice).toHaveTextContent(
        'if a lag or mean other than the load of the previous day was missing, the model read ' +
          'it as zero load and the forecast may come out too low.',
      )
    },
  )

  it('says the baseline is shown when LightGBM was not used', async () => {
    const day = fx.forecast('2026-11-21', false)
    for (const point of day.points) {
      point.lightgbm = null
    }
    day.runs = {
      lightgbm: run({
        degraded: true,
        degraded_checks: ['cutoff_hour_missing', 'lag_1d', 'lag_2d', 'mean_24h'],
        served_model: 'baseline_week',
      }),
      baseline_week: run({ degraded: null, degraded_checks: null, served_model: null }),
    }
    serve(day)
    renderApp()
    const notice = (await screen.findByText(NOTICE)).closest('.notice')
    expect(notice).toHaveTextContent('LightGBM was not used for this day')
    expect(notice).toHaveTextContent('which the missing hours do not affect')
    expect(notice).not.toHaveTextContent('as computed')
    expect(screen.getByText(/^Baseline peak for/)).toBeInTheDocument()
  })

  it('does not call the baseline unaffected when the week-old load is missing', async () => {
    const day = fx.forecast('2026-11-21', false)
    day.runs = {
      lightgbm: run({ degraded: true, degraded_checks: ['lag_7d'], served_model: 'baseline_week' }),
    }
    serve(day)
    renderApp()
    const notice = (await screen.findByText(NOTICE)).closest('.notice')
    expect(notice).toHaveTextContent('LightGBM was not used for this day')
    expect(notice).not.toHaveTextContent('do not affect')
  })

  it('does not claim the baseline is shown when it has no values either', async () => {
    const day = fx.forecast('2026-11-21', false)
    for (const point of day.points) {
      point.lightgbm = null
      point.baseline_week = null
    }
    day.runs = {
      lightgbm: run({
        degraded: true,
        degraded_checks: ['lag_7d', 'mean_168h'],
        served_model: 'baseline_week',
      }),
    }
    serve(day)
    renderApp()
    const notice = (await screen.findByText(NOTICE)).closest('.notice')
    expect(notice).toHaveTextContent('The baseline has no values either')
    expect(notice).toHaveTextContent('Use the SMARD forecast.')
    expect(notice).not.toHaveTextContent('show the baseline instead')
  })

  it.each([
    [
      ['cutoff_hour_missing', 'lag_1d', 'coverage_168h'],
      ['2.7 % to 3.7 %', 'Fewer than 90 %'],
    ],
    [['cutoff_hour_missing', 'x_new'], ['do not describe this forecast']],
  ])('explains a kept LightGBM run with checks %j', async (checks, texts) => {
    const day = fx.forecast('2026-11-21', false)
    day.runs = {
      lightgbm: run({ degraded: true, degraded_checks: checks, served_model: 'lightgbm' }),
    }
    serve(day)
    renderApp()
    const notice = (await screen.findByText(NOTICE)).closest('.notice')
    for (const text of texts) {
      expect(notice).toHaveTextContent(text)
    }
    expect(notice).not.toHaveTextContent('every input it reads was present')
  })

  it('quotes the replay when LightGBM handled the gap', async () => {
    const day = fx.forecast('2026-11-21', false)
    day.runs = {
      lightgbm: run({
        degraded: true,
        degraded_checks: ['cutoff_hour_missing', 'lag_1d'],
        served_model: 'lightgbm',
      }),
    }
    serve(day)
    renderApp()
    const notice = (await screen.findByText(NOTICE)).closest('.notice')
    expect(notice).toHaveTextContent('LightGBM is shown')
    expect(notice).toHaveTextContent('Compare it with the baseline and the SMARD forecast.')
    expect(notice).toHaveTextContent('2.7 % to 3.7 %, against 2.6 % with complete inputs')
    expect(screen.getByText(/^Forecast peak for/)).toBeInTheDocument()
  })

  // Below 1181 px the key figure panel has no note of its own, so every variant says it.
  it.each([
    ['the baseline served', ['cutoff_hour_missing', 'lag_2d'], 'baseline_week', true],
    ['the baseline served without values', ['lag_7d'], 'baseline_week', false],
    ['LightGBM with a thin week', ['coverage_168h'], 'lightgbm', true],
    ['LightGBM without the previous day', ['cutoff_hour_missing', 'lag_1d'], 'lightgbm', true],
    ['LightGBM with an unknown check', ['x_new'], 'lightgbm', true],
    ['a run stored before served_model', ['lag_7d'], undefined, true],
  ] as const)(
    'says that the backtest assumes complete inputs for %s',
    async (_, checks, served, baseline) => {
      const day = fx.forecast('2026-11-21', false)
      for (const point of day.points) {
        if (served === 'baseline_week') {
          point.lightgbm = null
        }
        if (!baseline) {
          point.baseline_week = null
        }
      }
      day.runs = {
        lightgbm: run({
          degraded: true,
          degraded_checks: [...checks],
          ...(served === undefined ? {} : { served_model: served }),
        }),
      }
      serve(day)
      renderApp()
      const notice = (await screen.findByText(NOTICE)).closest('.notice')
      expect(notice).toHaveTextContent('The backtest figures assume complete inputs.')
    },
  )

  it('quotes no replay when the model had all its inputs', async () => {
    // A gap in the middle of the week fails only coverage_168h; every feature is present.
    const day = fx.forecast('2026-11-21', false)
    day.runs = {
      lightgbm: run({
        degraded: true,
        degraded_checks: ['coverage_168h'],
        served_model: 'lightgbm',
      }),
    }
    serve(day)
    renderApp()
    const notice = (await screen.findByText(NOTICE)).closest('.notice')
    expect(notice).toHaveTextContent('every input it reads was present')
    expect(notice).not.toHaveTextContent('replay')
  })

  it('scores a day served by the baseline over the baseline hours', async () => {
    const day = fx.forecast('2026-11-20')
    for (const point of day.points) {
      point.lightgbm = null
    }
    day.runs = {
      lightgbm: run({
        degraded: true,
        degraded_checks: ['cutoff_hour_missing', 'lag_1d', 'mean_24h'],
        served_model: 'baseline_week',
      }),
    }
    serve(day)
    renderApp()
    await screen.findByText(/^Baseline peak for/)
    expect(screen.getByText(/^MAPE against the actual load over/)).toHaveTextContent(
      `over ${String(day.points.filter((p) => p.actual !== null).length)} of 24 hours`,
    )
    expect(screen.getByText('LightGBM model (not used for this day)')).toBeInTheDocument()
    expect(
      screen.getByRole('img', { name: /actual, baseline and SMARD forecast$/ }),
    ).toBeInTheDocument()
  })

  it('still explains a degraded run without known checks', async () => {
    const day = fx.forecast('2026-11-21', false)
    day.runs = { lightgbm: run({ degraded: true, degraded_checks: null }) }
    serve(day)
    renderApp()
    const title = await screen.findByText(NOTICE)
    const notice = title.closest('.notice')
    expect(notice).toHaveTextContent('Some of its inputs were missing')
    expect(notice?.querySelector('ul')).toBeNull()

    const other = fx.forecast('2026-11-21', false)
    other.runs = { lightgbm: run({ degraded: true, degraded_checks: ['new_check'] }) }
    serve(other)
    renderApp()
    expect(await screen.findByText('some of its input data')).toBeInTheDocument()
  })

  it('names the time after which the load values were missing after a stall', async () => {
    // A stall of 8 hours: the newest load hour is 01:00 to 02:00, LightGBM is not used.
    const day = fx.forecast('2026-11-21', false)
    for (const point of day.points) {
      point.lightgbm = null
    }
    day.runs = {
      lightgbm: run({
        degraded: true,
        degraded_checks: ['cutoff_hour_missing', 'lag_1d'],
        served_model: 'baseline_week',
        last_load_ts: '2026-11-20T01:00:00+01:00',
      }),
    }
    serve(day)
    renderApp()
    const notice = (await screen.findByText(NOTICE)).closest('.notice')
    expect(notice).toHaveTextContent(
      'Computed with incomplete load data. The newest load value available ended at 02:00 ' +
        '(UTC+1) on Fri 20 Nov 2026, so the forecast was made without the load values after ' +
        'that time. When this forecast was issued, these inputs were missing:',
    )
    expect(notice).toHaveTextContent('LightGBM was not used for this day')
  })

  it('names the time on the autumn clock-change day with its offset', async () => {
    const day = fx.forecast('2026-11-21', false)
    day.runs = {
      lightgbm: run({
        degraded: true,
        degraded_checks: ['cutoff_hour_missing', 'lag_1d'],
        served_model: 'lightgbm',
        last_load_ts: '2026-10-25T02:00:00+02:00',
      }),
    }
    serve(day)
    renderApp()
    const notice = (await screen.findByText(NOTICE)).closest('.notice')
    expect(notice).toHaveTextContent('ended at 02:00 (UTC+1) on Sun 25 Oct 2026')
  })

  it.each([
    ['the hour before the cutoff was present', ['lag_14d'], '2026-11-20T09:00:00+01:00'],
    ['the run names no newest hour', ['cutoff_hour_missing', 'lag_1d'], null],
    ['the run predates the field', ['cutoff_hour_missing', 'lag_1d'], undefined],
  ])('names no time when %s', async (_, checks, last) => {
    const day = fx.forecast('2026-11-21', false)
    day.runs = {
      lightgbm: run({
        degraded: true,
        degraded_checks: checks,
        served_model: 'baseline_week',
        ...(last === undefined ? {} : { last_load_ts: last }),
      }),
    }
    serve(day)
    renderApp()
    const notice = (await screen.findByText(NOTICE)).closest('.notice')
    expect(notice).not.toHaveTextContent('newest load value')
    expect(notice).toHaveTextContent('Computed with incomplete load data. When this forecast')
  })

  it.each([
    ['false', { degraded: false, degraded_checks: [] }],
    ['null', { degraded: null, degraded_checks: null }],
    ['missing', {}],
  ])('shows nothing when degraded is %s', async (_, extra) => {
    const day = fx.forecast('2026-11-21', false)
    day.runs = { lightgbm: run(extra), baseline_week: run({ degraded: true }) }
    serve(day)
    renderApp()
    await screen.findByText(/^Forecast peak for/)
    expect(screen.queryByText(NOTICE)).toBeNull()
  })
})

describe('Day selector', () => {
  it.each([[['2026-11-21']], [[]]])(
    'shows a single day as text without dead buttons (list %j)',
    async (days) => {
      serve(fx.forecast('2026-11-21', false), days)
      renderApp()
      await screen.findByText(/^Forecast peak for/)
      expect(screen.getByText('Delivery day').parentElement).toHaveTextContent(
        'Delivery day Sat 21 Nov 2026',
      )
      expect(screen.queryByRole('button', { name: 'Previous day' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Next day' })).toBeNull()
      expect(screen.queryByLabelText('Delivery day')).toBeNull()
    },
  )

  it('keeps the buttons and the list with two days', async () => {
    serve(fx.forecast('2026-11-21', false), ['2026-11-21', '2026-11-20'])
    renderApp()
    await screen.findByText(/^Forecast peak for/)
    expect(screen.getByRole('button', { name: 'Next day' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Previous day' })).toBeEnabled()
    expect(screen.getByLabelText('Delivery day')).toHaveValue('2026-11-21')
  })

  it('says nothing about skipped days when the previous day is the day before', async () => {
    serve(fx.forecast('2026-11-21', false), ['2026-11-21', '2026-11-20'])
    renderApp()
    await screen.findByText(/^Forecast peak for/)
    expect(screen.queryByText(/^No forecast was issued/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Previous day' })).not.toHaveAttribute(
      'aria-describedby',
    )
  })

  it.each([
    [['2026-11-24', '2026-11-22', '2026-11-21'], 'No forecast was issued for Mon 23 Nov 2026.'],
    [
      ['2026-11-24', '2026-11-21'],
      'No forecast was issued for Sun 22 Nov 2026 and Mon 23 Nov 2026.',
    ],
    [
      ['2026-11-24', '2026-11-19'],
      'No forecast was issued for the 4 days from Fri 20 Nov 2026 to Mon 23 Nov 2026.',
    ],
  ])('names the days without a forecast before the shown day (%j)', async (days, text) => {
    serve(fx.forecast('2026-11-24', false), days)
    renderApp()
    await screen.findByText(/^Forecast peak for/)
    expect(screen.getByText(/^No forecast was issued/)).toHaveTextContent(text)
    // The note describes the button that skips the gap, and the controls stay as they were.
    const previous = screen.getByRole('button', { name: 'Previous day' })
    // The dates in the note are joined by no-break spaces.
    expect(previous).toHaveAccessibleDescription(
      text.replace(/(\w{3}) (\d+) (\w{3}) (\d{4})/g, '$1\u00a0$2\u00a0$3\u00a0$4'),
    )
    expect(previous).toBeEnabled()
    expect(screen.getByLabelText('Delivery day')).toHaveValue('2026-11-24')
  })

  it('puts the note after the chart frame on phones and points the button there', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 640px)',
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }))
    serve(fx.forecast('2026-11-24', false), ['2026-11-24', '2026-11-22'])
    const { container } = renderApp()
    await screen.findByText(/^Forecast peak for/)
    const note = screen.getByText(/^No forecast was issued/)
    expect(container.querySelector('.forecast-controls')).not.toContainElement(note)
    expect(container.querySelector('.forecast-body')?.nextElementSibling).toBe(note)
    expect(screen.getByRole('button', { name: 'Previous day' })).toHaveAccessibleDescription(
      'No forecast was issued for Mon\u00a023\u00a0Nov\u00a02026.',
    )
  })

  it('counts calendar days across a clock change', async () => {
    serve(fx.forecast('2026-10-27', false), ['2026-10-27', '2026-10-24'])
    renderApp()
    await screen.findByText(/^Forecast peak for/)
    expect(screen.getByText(/^No forecast was issued/)).toHaveTextContent(
      'No forecast was issued for Sun 25 Oct 2026 and Mon 26 Oct 2026.',
    )
  })
})

function lastForecast(day: string) {
  return {
    model: 'lightgbm',
    delivery_day: day,
    issued_at: `${day}T00:00:00+01:00`,
  }
}

const STALE = /^No forecast has been issued for/

describe('Stale forecast note', () => {
  it('names the days without a forecast after the newest one', async () => {
    // The pipeline stopped after the forecast for 1 Dec and ran again on the morning of 5 Dec.
    const status = fx.status({
      generated_at: '2026-12-05T10:00:00+01:00',
      last_forecast: lastForecast('2026-12-01'),
    })
    serve(fx.forecast('2026-12-01', false), ['2026-12-01', '2026-11-30'], status)
    renderApp()
    const headline = await screen.findByText(/^Forecast peak for/)
    const note = screen.getByText(STALE).closest('.notice')
    expect(note).not.toBeNull()
    expect(note).toHaveTextContent(
      'No forecast has been issued for the 4 days from Wed 2 Dec 2026 to Sat 5 Dec 2026. ' +
        'The newest forecast is for Tue 1 Dec 2026. ' +
        'The forecast for Sun 6 Dec 2026 is expected between 12:00 and 21:00 today if the ' +
        'pipeline runs.',
    )
    expect(note).toHaveClass('notice-warn')
    // It follows the headline and comes before the day selector.
    const previous = screen.getByRole('button', { name: 'Previous day' })
    if (note !== null) {
      expect(headline.compareDocumentPosition(note)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
      expect(note.compareDocumentPosition(previous)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    }
  })

  it('is in place before the forecast arrives', async () => {
    const status = fx.status({
      generated_at: '2026-12-05T10:00:00+01:00',
      last_forecast: lastForecast('2026-12-01'),
    })
    mockFetch({
      '/api/v1/status': () => ({ body: status }),
      '/api/v1/series': () => ({ body: fx.catalog() }),
      '/api/v1/forecasts/days': () => new Promise<never>(() => undefined),
      '/api/v1/backtest/metrics': () => ({ body: fx.backtest() }),
      '/api/v1/actuals': (url) => ({
        body: fx.actuals((url.searchParams.get('series') ?? '').split(',')),
      }),
    })
    renderApp()
    expect(await screen.findByText(STALE)).toBeInTheDocument()
    expect(screen.queryByText(/^Forecast peak for/)).toBeNull()
  })

  it('names only tomorrow from 21:00 when the newest forecast is for today', async () => {
    const status = fx.status({
      generated_at: '2026-11-20T21:00:00+01:00',
      last_forecast: lastForecast('2026-11-20'),
    })
    serve(fx.forecast('2026-11-20', false), ['2026-11-20', '2026-11-19'], status)
    renderApp()
    await screen.findByText(/^Forecast peak for/)
    expect(screen.getByText(STALE).closest('.notice')).toHaveTextContent(
      'No forecast has been issued for Sat 21 Nov 2026. ' +
        'The newest forecast is for Fri 20 Nov 2026. ' +
        'The forecast for Sun 22 Nov 2026 is expected between 12:00 and 21:00 tomorrow if the ' +
        'pipeline runs.',
    )
  })

  it('says the forecast for tomorrow is due by 21:00 in the afternoon', async () => {
    const status = fx.status({
      generated_at: '2026-12-05T12:00:00+01:00',
      last_forecast: lastForecast('2026-12-04'),
    })
    serve(fx.forecast('2026-12-04', false), ['2026-12-04', '2026-12-03'], status)
    renderApp()
    await screen.findByText(/^Forecast peak for/)
    expect(screen.getByText(STALE).closest('.notice')).toHaveTextContent(
      'No forecast has been issued for Sat 5 Dec 2026. ' +
        'The newest forecast is for Fri 4 Dec 2026. ' +
        'The forecast for Sun 6 Dec 2026 is expected by 21:00 today if the pipeline runs.',
    )
  })

  it.each([
    ['2026-11-21', '2026-11-20T14:02:00+01:00'],
    ['2026-11-20', '2026-11-20T11:00:00+01:00'],
    ['2026-11-20', '2026-11-20T20:59:00+01:00'],
    ['2026-11-21', '2026-11-20T23:59:00+01:00'],
    ['2026-11-21', '2026-11-21T00:00:00+01:00'],
  ])('says nothing when the newest forecast, for %s, is current at %s', async (day, now) => {
    const status = fx.status({ generated_at: now, last_forecast: lastForecast(day) })
    serve(fx.forecast(day, false), [day, '2026-11-19'], status)
    renderApp()
    await screen.findByText(/^Forecast peak for/)
    expect(screen.queryByText(STALE)).toBeNull()
  })
})

describe('Actual peak', () => {
  it('stands under the forecast peak on a day that has ended with every actual', async () => {
    const day = fx.forecast('2026-11-19')
    day.points[11] = { ...day.points[11], actual: 75_900 } as ForecastDay['points'][number]
    serve(day, ['2026-11-19'])
    const { container } = renderApp()
    expect(await screen.findByText(/^Forecast peak for Thursday 19 November/)).toBeInTheDocument()
    expect(container.querySelector('.headline-actual')).toHaveTextContent(
      'Actual peak 75.9 GW at 11:00',
    )
  })

  it('holds its line without a value while an hour of the ended day has no actual', async () => {
    const day = fx.forecast('2026-11-19')
    day.points[23] = { ...day.points[23], actual: null } as ForecastDay['points'][number]
    serve(day, ['2026-11-19'])
    const { container } = renderApp()
    await screen.findByText(/^Forecast peak for/)
    expect(container.querySelector('.headline-actual')).toHaveTextContent(
      'Actual peak not known yet',
    )
  })

  it('has no line on a day that has not ended', async () => {
    serve(fx.forecast('2026-11-20'), ['2026-11-20'])
    const { container } = renderApp()
    await screen.findByText(/^Forecast peak for/)
    expect(container.querySelector('.headline-actual')).toBeNull()
  })

  it('is held by the loading hero when the newest day has ended', async () => {
    const status = fx.status({
      last_forecast: {
        model: 'lightgbm',
        delivery_day: '2026-11-19',
        issued_at: '2026-11-18T12:05:00+01:00',
      },
    })
    mockFetch({
      '/api/v1/status': () => ({ body: status }),
      '/api/v1/series': () => ({ body: fx.catalog() }),
      '/api/v1/forecasts/days': () => ({ body: { days: ['2026-11-19'], limit: 400 } }),
      '/api/v1/forecasts': () => new Promise(() => undefined),
      '/api/v1/backtest/metrics': () => ({ body: fx.backtest() }),
      '/api/v1/actuals': (url) => ({
        body: fx.actuals((url.searchParams.get('series') ?? '').split(',')),
      }),
    })
    const { container } = renderApp()
    await screen.findByText('Loading forecast')
    expect(container.querySelector('.skeleton-hero .headline-actual')).not.toBeNull()
  })
})
