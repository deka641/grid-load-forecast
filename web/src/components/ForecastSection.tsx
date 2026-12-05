import { useCallback, useState } from 'react'

import type { ForecastDay, ForecastPoint, ForecastRunInfo } from '../api/client'
import { useSharedNotice } from '../api/failures'
import { useBacktest, useForecast, useForecastDays } from '../api/queries'
import { Chart } from '../charts/LazyChart'
import { FORECAST_SERIES, LINE_STYLES, forecastOption, peakArrival } from '../charts/options'
import type { ChartLayout } from '../charts/options'
import type { Palette } from '../charts/palette'
import { NOT_AVAILABLE, formatGW, formatPercent } from '../lib/format'
import { MODELS, actualPeakFigure, dayErrors, hasActuals, headlineParts } from '../lib/metrics'
import { dayEndedAt, daysPhrase, missingForecastDays, neighbours, nextForecast } from '../lib/days'
import {
  COMPLETE_INPUTS,
  hasInputGaps,
  loadMissingAfter,
  missingInputs,
  servedForecast,
} from '../lib/degraded'
import { addDays, dayShort, offsetLabel, wallClock } from '../lib/time'
import { useMediaQuery } from '../lib/useMediaQuery'
import { KeyFigures } from './KeyFigures'
import { Legend } from './Legend'
import {
  ControlsSkeleton,
  HeldHero,
  HeroSkeleton,
  Loading,
  QueryProblem,
  SharedNotice,
} from './Notice'
import { NO_FORECAST, describeError, isFailure, noForecastFor } from './messages'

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

/**
 * The figure with its value and hour set large and the unit and "at" set back, in spans
 * around the same text, so it reads the same to a screen reader.
 */
function FigureText({ figure }: { figure: string }) {
  const parts = /^(\S+) (\S+) at (.+)$/.exec(figure)
  if (parts === null) {
    return figure
  }
  const [, value, unit, at] = parts
  return (
    <>
      <span className="hf-num">{value}</span> <span className="hf-unit">{unit}</span>{' '}
      <span className="hf-at">at</span> <span className="hf-num">{at}</span>
    </>
  )
}

/**
 * The actual peak under the forecast peak, on a day that has ended. Whether the line is there
 * depends only on the day and the status time, which the loading hero knows too, so it holds
 * the place and nothing moves when the forecast arrives (see HeroSkeleton).
 */
function ActualPeak({ points }: { points: readonly ForecastPoint[] }) {
  const figure = actualPeakFigure(points)
  return (
    <p className="headline-actual">
      {figure === null ? (
        'Actual peak not known yet'
      ) : (
        <>
          Actual peak <span className="ha-num">{figure}</span>
        </>
      )}
    </p>
  )
}

function Headline({ forecast, ended }: { forecast: ForecastDay; ended: boolean }) {
  const served = servedForecast(forecast.runs.lightgbm)
  const { lead, figure } = headlineParts(forecast.delivery_day, forecast.points, served)
  const headline = (
    <p className="headline">
      {figure === null ? (
        lead
      ) : (
        <>
          <span className="headline-lead">{lead}</span>{' '}
          <span
            className={served === 'lightgbm' ? 'headline-figure' : 'headline-figure is-baseline'}
          >
            <FigureText figure={figure} />
          </span>
        </>
      )}
    </p>
  )
  if (!ended) {
    return headline
  }
  return (
    <div className="hero-peak">
      {headline}
      <ActualPeak points={forecast.points} />
    </div>
  )
}

const SKIPPED_NOTE_ID = 'skipped-days-note'
/** The phone layout of styles.css, where the day selector takes the full row. */
const PHONE = '(max-width: 640px)'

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
  return `No forecast was issued for ${daysPhrase(first, last)}.`
}

/**
 * Shown while the newest forecast is older than the day due at the time of the status
 * (see FORECAST_DUE_FROM), so the headline is not read as the forecast for today. It needs
 * only the status, which is loaded before this section mounts, so it is in place from the
 * first frame and nothing moves when the forecast arrives. It names the newest day, not
 * the one shown, so it stays true when another day is chosen, and says when the next
 * forecast is expected (see nextForecast).
 */
function StaleForecastNote({ newest, now }: { newest: string | null; now: string }) {
  if (newest === null) {
    return null
  }
  const missing = missingForecastDays(newest, now)
  if (missing === null) {
    return null
  }
  const next = nextForecast(now)
  return (
    <p className="notice notice-warn stale-forecast">
      <strong>No forecast has been issued for {daysPhrase(missing.first, missing.last)}.</strong>{' '}
      The newest forecast is for {dayShort(newest)}.
      {next === null
        ? null
        : ` The forecast for ${dayShort(next.day)} is expected ${next.when} if the pipeline runs.`}
    </p>
  )
}

/**
 * `skipped`: the note on days without a forecast before the shown day, which describes the
 * Previous day button. `noteInRow`: the note stands beside the controls; on phones it stands
 * after the chart frame instead (see ForecastSection), and the button points there.
 */
function DaySelector({
  days,
  current,
  onSelect,
  skipped,
  noteInRow,
}: {
  days: readonly string[]
  current: string
  onSelect: (day: string) => void
  skipped: string | null
  noteInRow: boolean
}) {
  const { older, newer } = neighbours(days, current)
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
      {skipped === null || !noteInRow ? null : (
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
  if (!hasInputGaps(run)) {
    return null
  }
  const missing = missingInputs(run.degraded_checks)
  const after = loadMissingAfter(run)
  return (
    <div className="notice notice-warn degraded">
      <p>
        <strong>Computed with incomplete load data.</strong>{' '}
        {after === null
          ? null
          : `The newest load value available ended at ${after}, so the forecast was made without the load values after that time. `}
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
      {consequence(run, forecast.points)}
    </div>
  )
}

const REPLAY =
  'indicative: one model trained before the window, 31 delivery days from 20 Oct to 19 Nov 2026'

/** What the gaps mean for the values shown, by the model the run says it served. */
function consequence(run: ForecastRunInfo, points: readonly ForecastPoint[]) {
  const checks = run.degraded_checks ?? []
  if (run.served_model === 'baseline_week') {
    const notUsed =
      'LightGBM was not used for this day: an input was missing that the model never lacks in ' +
      'normal operation, and it would have read it as zero load. In a replay of a stall of 23 ' +
      `hours before the cutoff (${REPLAY}), such forecasts were on average 3.5 GW too low.`
    if (!points.some((p) => p.baseline_week !== null)) {
      return (
        <p>
          {notUsed} The baseline has no values either, because the load of seven days earlier is
          missing too, so this day has no forecast of its own. {COMPLETE_INPUTS} Use the SMARD
          forecast.
        </p>
      )
    }
    const weekIntact = !checks.includes('lag_7d')
    return (
      <p>
        {notUsed} The headline and the baseline line show the baseline instead, the load of the same
        hour seven days earlier
        {weekIntact ? ', which the missing hours do not affect' : ', where it has a value'}. Read
        the backtest MAPE of the baseline for it, not that of LightGBM. {COMPLETE_INPUTS}
      </p>
    )
  }
  if (run.served_model === 'lightgbm') {
    const coverage = checks.includes('coverage_168h')
    const rest = checks.filter((check) => check !== 'coverage_168h')
    const coverageNote = coverage
      ? ' Fewer than 90\u00a0% of the load values of the 168 hours before the cutoff were present.'
      : ''
    if (rest.length === 0 && coverage) {
      return (
        <p>
          LightGBM is shown: every input it reads was present, but fewer than 90&nbsp;% of the load
          values of the 168 hours before the cutoff were. {COMPLETE_INPUTS} They may understate the
          error of this forecast. Compare it with the baseline and the SMARD forecast.
        </p>
      )
    }
    if (rest.length > 0 && rest.every((c) => c === 'cutoff_hour_missing' || c === 'lag_1d')) {
      return (
        <p>
          LightGBM is shown: it has seen the load of the previous day missing in training, so it
          does not read it as zero, but its error grows. In a replay of stalls of 1 to 6 hours
          before the cutoff ({REPLAY}), its MAPE was 2.7&nbsp;% to 3.7&nbsp;%, against 2.6&nbsp;%
          with complete inputs and 3.8&nbsp;% for the baseline. {COMPLETE_INPUTS}
          {coverageNote} Compare it with the baseline and the SMARD forecast.
        </p>
      )
    }
    return (
      <p>
        LightGBM is shown. {COMPLETE_INPUTS} They do not describe this forecast. Compare it with the
        baseline and the SMARD forecast.
      </p>
    )
  }
  // The checks behind the inputs the model never lacks in training (ALLOWED_MISSING in the
  // pipeline holds only lag_1d); with one of them failed, the run says so directly.
  const unseen = checks.some((check) => ZERO_READ_CHECKS.has(check))
  return (
    <p>
      The values are LightGBM&apos;s output as computed. This forecast was stored before the
      pipeline checked whether the model can handle the missing inputs;{' '}
      {unseen
        ? 'a lag or mean other than the load of the previous day was missing, which the model read as zero load, so the forecast is likely to come out too low in the hours concerned.'
        : 'if a lag or mean other than the load of the previous day was missing, the model read it as zero load and the forecast may come out too low.'}{' '}
      {COMPLETE_INPUTS} They do not apply to it. Compare it with the baseline and the SMARD
      forecast.
    </p>
  )
}

/** Failed checks of a lag or mean that LightGBM never lacks in training. */
const ZERO_READ_CHECKS = new Set(['lag_2d', 'lag_7d', 'lag_14d', 'mean_24h', 'mean_168h'])

function ForecastView({ forecast }: { forecast: ForecastDay }) {
  const { points } = forecast
  const served = servedForecast(forecast.runs.lightgbm)
  const build = useCallback(
    (palette: Palette, layout: ChartLayout) => forecastOption(points, palette, layout, served),
    [points, served],
  )
  const arrival = useCallback(
    (palette: Palette) => peakArrival(points, palette, served),
    [points, served],
  )
  const hours = points.length
  return (
    <>
      <DegradedNotice forecast={forecast} />
      {/* The legend and, on clock-change days, the note on the dashed line head the chart. */}
      <div className="chart-head">
        <Legend
          items={legendItems(hasActuals(points), served === 'lightgbm')}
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
        label={`Line chart of the grid load on ${dayShort(forecast.delivery_day)} in GW by local hour: ${served === 'lightgbm' ? 'actual, LightGBM model, baseline and SMARD forecast' : 'actual, baseline and SMARD forecast'}`}
        className="chart-forecast"
        dataLabel="Hourly forecast table"
      >
        <ForecastTable forecast={forecast} />
      </Chart>
      <DayErrorsRow points={points} />
    </>
  )
}

/**
 * `newest` is the delivery day of the newest forecast and `now` the time of the status
 * response, both from the status, so the note on a missing forecast ignores the browser clock.
 */
export function ForecastSection({ newest, now }: { newest: string | null; now: string }) {
  // undefined: the newest day, which is the first of the day list once that is known.
  const [day, setDay] = useState<string | undefined>(undefined)
  const days = useForecastDays(true)
  const list = days.data?.days ?? []
  // Ask for the newest listed day by date, so a later explicit request hits the same cache entry.
  const requested = day ?? list[0]
  const forecast = useForecast(requested, day !== undefined || !days.isPending)
  // The same query as the backtest section, so this needs no request of its own.
  const backtest = useBacktest(true)
  // A failure that the page reports once for several sections keeps its Retry in the one
  // notice, which this section shows in the place of its headline.
  const sharedNotice = useSharedNotice()
  // On phones the day selector takes the full row, and the note on skipped days would get a
  // row of its own under it. The list of days arrives before the forecast, so that row would
  // push the chart frame down while it loads; the note stands after the frame there instead.
  const phone = useMediaQuery(PHONE)
  const shared = sharedNotice?.reason ?? null
  const notFound = day === undefined ? NO_FORECAST : noForecastFor(day)
  const failed = forecast.isError && isFailure(forecast.error, notFound)
  const hostsNotice = sharedNotice?.host === 'forecast'

  let body
  if (forecast.isPending) {
    body = <Loading what="forecast" reserve="forecast" />
  } else if (forecast.isError) {
    body = (
      <QueryProblem
        what="the forecast"
        error={forecast.error}
        notFound={notFound}
        onRetry={() => void forecast.refetch()}
        reserve="forecast"
      />
    )
  } else {
    body = <ForecastView forecast={forecast.data} />
  }

  const loaded = forecast.data !== undefined && !forecast.isError
  // The day the forecast will be for: the requested one, or the newest before the list is in.
  const pendingDay = requested ?? newest
  const pendingEnded = pendingDay !== null && dayEndedAt(pendingDay, now)
  let hero
  if (loaded) {
    const gaps = hasInputGaps(forecast.data.runs.lightgbm)
    hero = (
      <div className="forecast-hero">
        <Headline forecast={forecast.data} ended={dayEndedAt(forecast.data.delivery_day, now)} />
        {backtest.data ? (
          <KeyFigures backtest={backtest.data} inputGaps={gaps} dayType={forecast.data.day_type} />
        ) : backtest.isPending ? (
          <KeyFigures backtest={null} inputGaps={gaps} />
        ) : null}
      </div>
    )
  } else if (hostsNotice || failed) {
    // Until Retry brings the forecast, the slot keeps the height it had while loading.
    hero = <HeldHero actual={pendingEnded}>{hostsNotice ? <SharedNotice /> : null}</HeldHero>
  } else if (forecast.isPending) {
    hero = <HeroSkeleton actual={pendingEnded} />
  } else {
    hero = null
  }

  // The selector follows the requested day, not placeholder data still on screen.
  const shownDay = requested ?? forecast.data?.delivery_day
  const daysFailed = days.isError && shownDay === undefined
  const skipped =
    shownDay === undefined ? null : skippedDaysNote(neighbours(list, shownDay).older, shownDay)
  return (
    <section className="section" aria-labelledby="forecast-title">
      <h2 id="forecast-title" className="section-title eyebrow">
        Day-ahead forecast
      </h2>
      {hero}
      {/* With a forecast on screen, the shared notice cannot take the headline's place. */}
      {loaded && hostsNotice ? <SharedNotice /> : null}
      <StaleForecastNote newest={newest} now={now} />
      <div className={daysFailed ? 'forecast-controls held' : 'forecast-controls'}>
        {shownDay !== undefined ? (
          <DaySelector
            days={list}
            current={shownDay}
            onSelect={setDay}
            skipped={skipped}
            noteInRow={!phone}
          />
        ) : days.isPending ? (
          <ControlsSkeleton />
        ) : null}
        {days.isError && describeError(days.error) === shared ? (
          <p className="inline-note">
            The list of forecast days could not be loaded; see the notice above.
          </p>
        ) : days.isError ? (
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
      {phone && skipped !== null ? (
        <p id={SKIPPED_NOTE_ID} className="inline-note skipped-days-end">
          {skipped}
        </p>
      ) : null}
    </section>
  )
}
