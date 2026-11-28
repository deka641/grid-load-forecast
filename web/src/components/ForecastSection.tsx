import { useCallback, useState } from 'react'

import type { ForecastDay, ForecastPoint, ForecastRunInfo } from '../api/client'
import { useBacktest, useForecast, useForecastDays } from '../api/queries'
import { Chart } from '../charts/LazyChart'
import { FORECAST_SERIES, LINE_STYLES, forecastOption, peakArrival } from '../charts/options'
import type { ChartLayout } from '../charts/options'
import type { Palette } from '../charts/palette'
import { NOT_AVAILABLE, formatGW, formatPercent } from '../lib/format'
import { MODELS, dayErrors, hasActuals, headlineParts } from '../lib/metrics'
import { neighbours } from '../lib/days'
import { missingInputs, servedForecast } from '../lib/degraded'
import { addDays, dayShort, offsetLabel, wallClock } from '../lib/time'
import { KeyFigures } from './KeyFigures'
import { Legend } from './Legend'
import { ControlsSkeleton, HeroSkeleton, Loading, QueryProblem } from './Notice'
import { NO_FORECAST, noForecastFor } from './messages'

function legendItems(withActual: boolean, withModel: boolean) {
  return FORECAST_SERIES.map((s) => ({
    key: s.key,
    label: s.label,
    pattern: LINE_STYLES[s.key].pattern,
    width: LINE_STYLES[s.key].width,
    empty: (s.key === 'actual' && !withActual) || (s.key === 'lightgbm' && !withModel),
    ...(s.key === 'lightgbm' ? { emptyNote: 'not used for this day' } : {}),
  }))
}

function Headline({ forecast }: { forecast: ForecastDay }) {
  const { lead, figure } = headlineParts(
    forecast.delivery_day,
    forecast.points,
    servedForecast(forecast.runs.lightgbm),
  )
  return (
    <p className="headline">
      {figure === null ? (
        lead
      ) : (
        <>
          <span className="headline-lead">{lead}</span>{' '}
          <span className="headline-figure">{figure}</span>
        </>
      )}
    </p>
  )
}

const SKIPPED_NOTE_ID = 'skipped-days-note'

/**
 * The days between the shown day and the previous listed one, which got no forecast: a day
 * is forecast only by runs on the day before, so a day missed while the pipeline was down
 * is never forecast later. Calendar days, so a clock change does not matter.
 */
function skippedDaysNote(older: string | undefined, current: string): string | null {
  if (older === undefined) {
    return null
  }
  const first = addDays(older, 1)
  const last = addDays(current, -1)
  if (first > last) {
    return null
  }
  let count = 1
  while (addDays(first, count) <= last) {
    count += 1
  }
  const days =
    count === 1
      ? dayShort(first)
      : count === 2
        ? `${dayShort(first)} and ${dayShort(last)}`
        : `the ${String(count)} days from ${dayShort(first)} to ${dayShort(last)}`
  return `No forecast was issued for ${days}.`
}

function DaySelector({
  days,
  current,
  onSelect,
}: {
  days: readonly string[]
  current: string
  onSelect: (day: string) => void
}) {
  const { older, newer } = neighbours(days, current)
  const skipped = skippedDaysNote(older, current)
  const options = days.includes(current) ? days : [current, ...days]
  // With a single day there is nothing to choose: plain text instead of dead controls.
  if (options.length < 2) {
    return (
      <p className="day-single">
        <span className="muted">Delivery day</span> {dayShort(current)}
      </p>
    )
  }
  return (
    <>
      <div className="day-selector">
        <button
          type="button"
          className="button"
          disabled={older === undefined}
          aria-describedby={skipped === null ? undefined : SKIPPED_NOTE_ID}
          onClick={
            older === undefined
              ? undefined
              : () => {
                  onSelect(older)
                }
          }
        >
          Previous day
        </button>
        <label className="day-select">
          <span className="visually-hidden">Delivery day</span>
          <select
            value={current}
            onChange={(event) => {
              onSelect(event.target.value)
            }}
          >
            {options.map((day) => (
              <option key={day} value={day}>
                {dayShort(day)}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="button"
          disabled={newer === undefined}
          onClick={
            newer === undefined
              ? undefined
              : () => {
                  onSelect(newer)
                }
          }
        >
          Next day
        </button>
      </div>
      {skipped === null ? null : (
        <p id={SKIPPED_NOTE_ID} className="inline-note">
          {skipped}
        </p>
      )}
    </>
  )
}

function DayErrorsRow({ points }: { points: readonly ForecastPoint[] }) {
  if (!hasActuals(points)) {
    return (
      <p className="day-errors">
        <span className="day-errors-label">This day</span>
        <span className="muted">No actual load published yet, so the error is not known.</span>
      </p>
    )
  }
  const errors = dayErrors(points)
  // On a day served by the baseline there is no LightGBM error; the baseline sets the hours.
  const hours = (errors.lightgbm ?? errors.baseline_week)?.hours ?? 0
  const tsoHours = errors.tso?.hours ?? 0
  return (
    <div className="day-errors">
      <span className="day-errors-label">This day</span>
      <dl className="day-errors-list">
        {MODELS.map((m) => {
          const error = errors[m.key]
          return (
            <div key={m.key}>
              <dt>{m.short}</dt>
              <dd>{error ? formatPercent(error.mape) : NOT_AVAILABLE}</dd>
            </div>
          )
        })}
      </dl>
      <span className="muted">
        MAPE against the actual load over {String(hours)} of {String(points.length)} hours
        {tsoHours === hours ? '' : `; SMARD forecast over ${String(tsoHours)} hours`}
      </span>
    </div>
  )
}

function ForecastTable({ forecast }: { forecast: ForecastDay }) {
  const text = (value: number | null) => (value === null ? NOT_AVAILABLE : formatGW(value))
  return (
    <table>
      <caption>Hourly load for {dayShort(forecast.delivery_day)} in GW</caption>
      <thead>
        <tr>
          <th scope="col">Hour</th>
          {FORECAST_SERIES.map((s) => (
            <th key={s.key} scope="col">
              {s.label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {forecast.points.map((point) => (
          <tr key={point.ts}>
            <th scope="row">
              {wallClock(point.ts)} ({offsetLabel(point.ts)})
            </th>
            {FORECAST_SERIES.map((s) => (
              <td key={s.key}>{text(point[s.key])}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/**
 * Shown only when the model run says so: degraded true, or the baseline served in place of
 * LightGBM. A run that is not assessed (null) or complete (false) shows nothing.
 */
function DegradedNotice({ forecast }: { forecast: ForecastDay }) {
  const run = forecast.runs.lightgbm
  if (run === undefined || (run.degraded !== true && run.served_model !== 'baseline_week')) {
    return null
  }
  const missing = missingInputs(run.degraded_checks)
  return (
    <div className="notice notice-warn degraded">
      <p>
        <strong>Computed with incomplete load data.</strong>{' '}
        {missing.length === 0
          ? 'Some of its inputs were missing when this forecast was issued.'
          : 'When this forecast was issued, these inputs were missing:'}
      </p>
      {missing.length === 0 ? null : (
        <ul>
          {missing.map((phrase) => (
            <li key={phrase}>{phrase}</li>
          ))}
        </ul>
      )}
      {consequence(run)}
    </div>
  )
}

/** What the gaps mean for the values shown, by the model the run says it served. */
function consequence(run: ForecastRunInfo) {
  if (run.served_model === 'baseline_week') {
    const weekIntact = !(run.degraded_checks ?? []).includes('lag_7d')
    return (
      <p>
        LightGBM was not used for this day: some inputs were missing that it never lacked in
        training, and it would have read them as zero load, which gives a forecast far too low. The
        headline and the baseline line show the baseline instead, the load of the same hour seven
        days earlier{weekIntact ? ', which the missing hours do not affect' : ''}. Read the backtest
        MAPE of the baseline for it, not that of LightGBM.
      </p>
    )
  }
  const onlyLag1d = (run.degraded_checks ?? []).every(
    (check) => check === 'cutoff_hour_missing' || check === 'lag_1d',
  )
  if (run.served_model === 'lightgbm' && onlyLag1d) {
    return (
      <p>
        LightGBM is shown: it lacked the load of the previous day in training too and handles that
        gap, but its error is larger than in the backtest, which assumes every hour up to the cutoff
        was published on time. In a replay of outages of 1 to 6 hours before the cutoff over 31 days
        (20 Oct to 19 Nov 2026), its MAPE was 2.7 % to 3.7 %, against 2.6 % with complete inputs and
        3.8 % for the baseline. Compare it with the baseline and the SMARD forecast.
      </p>
    )
  }
  if (run.served_model === 'lightgbm') {
    return (
      <p>
        LightGBM is shown: every input it reads was present. Its error may still be larger than in
        the backtest, which assumes every hour up to the cutoff was published on time. Compare it
        with the baseline and the SMARD forecast.
      </p>
    )
  }
  return (
    <p>
      The values are LightGBM&apos;s output as computed. This forecast was stored before the
      pipeline checked whether the model can handle the missing inputs; a missing lag or mean that
      it never lacked in training is read as zero load, and the forecast comes out too low. The
      backtest figures assume complete inputs and do not apply to it. Compare it with the baseline
      and the SMARD forecast.
    </p>
  )
}

function ForecastView({ forecast }: { forecast: ForecastDay }) {
  const { points } = forecast
  const build = useCallback(
    (palette: Palette, layout: ChartLayout) => forecastOption(points, palette, layout),
    [points],
  )
  const arrival = useCallback((palette: Palette) => peakArrival(points, palette), [points])
  const hours = points.length
  return (
    <>
      <DegradedNotice forecast={forecast} />
      {/* The legend and, on clock-change days, the note on the dashed line head the chart. */}
      <div className="chart-head">
        <Legend
          items={legendItems(
            hasActuals(points),
            points.some((p) => p.lightgbm !== null),
          )}
          label="Lines in the forecast chart"
        />
        {hours === 24 ? null : (
          <p className="clock-change">
            <svg
              className="clock-change-key"
              width="6"
              height="14"
              viewBox="0 0 6 14"
              aria-hidden="true"
            >
              <line x1="3" y1="0" x2="3" y2="14" strokeDasharray="4 3" />
            </svg>
            Clock change: this day has {String(hours)} hours
            {hours === 25
              ? ', so 02:00 appears twice, first in summer time (UTC+2), then in winter time (UTC+1)'
              : ', 02:00 does not exist'}
            .
          </p>
        )}
      </div>
      <Chart
        build={build}
        arrival={arrival}
        label={`Line chart of the grid load on ${dayShort(forecast.delivery_day)} in GW by local hour: actual, LightGBM model, baseline and SMARD forecast`}
        className="chart-forecast"
        dataLabel="Hourly forecast table"
      >
        <ForecastTable forecast={forecast} />
      </Chart>
      <DayErrorsRow points={points} />
    </>
  )
}

export function ForecastSection() {
  // undefined: the newest day, which is the first of the day list once that is known.
  const [day, setDay] = useState<string | undefined>(undefined)
  const days = useForecastDays(true)
  const list = days.data?.days ?? []
  // Ask for the newest listed day by date, so a later explicit request hits the same cache entry.
  const requested = day ?? list[0]
  const forecast = useForecast(requested, day !== undefined || !days.isPending)
  // The same query as the backtest section, so this needs no request of its own.
  const backtest = useBacktest(true)

  let body
  if (forecast.isPending) {
    body = <Loading what="forecast" reserve="forecast" />
  } else if (forecast.isError) {
    body = (
      <QueryProblem
        what="the forecast"
        error={forecast.error}
        notFound={day === undefined ? NO_FORECAST : noForecastFor(day)}
        onRetry={() => void forecast.refetch()}
      />
    )
  } else {
    body = <ForecastView forecast={forecast.data} />
  }

  // The selector follows the requested day, not placeholder data still on screen.
  const shownDay = requested ?? forecast.data?.delivery_day
  return (
    <section className="section" aria-labelledby="forecast-title">
      <h2 id="forecast-title" className="section-title eyebrow">
        Day-ahead forecast
      </h2>
      {forecast.data && !forecast.isError ? (
        <div className="forecast-hero">
          <Headline forecast={forecast.data} />
          {backtest.data ? (
            <KeyFigures backtest={backtest.data} />
          ) : backtest.isPending ? (
            <KeyFigures backtest={null} />
          ) : null}
        </div>
      ) : forecast.isPending ? (
        <HeroSkeleton />
      ) : null}
      <div className="forecast-controls">
        {shownDay !== undefined ? (
          <DaySelector days={list} current={shownDay} onSelect={setDay} />
        ) : days.isPending ? (
          <ControlsSkeleton />
        ) : null}
        {days.isError ? (
          <p className="inline-note">
            The list of forecast days could not be loaded.{' '}
            <button type="button" className="link-button" onClick={() => void days.refetch()}>
              Retry
            </button>
          </p>
        ) : null}
      </div>
      <div className="forecast-body" aria-busy={forecast.isPlaceholderData}>
        {body}
      </div>
    </section>
  )
}
