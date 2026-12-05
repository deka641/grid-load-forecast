import type { CSSProperties } from 'react'

import type { BacktestMetrics } from '../api/client'
import { NOT_AVAILABLE, formatPercent } from '../lib/format'
import { MODELS, keyFigureScope } from '../lib/metrics'
import type { DayType } from '../lib/metrics'

/**
 * The backtest MAPE of each forecast for the day type of the shown day (see keyFigureScope),
 * from the backtest the page loads anyway, so the peak can be read against how accurate the
 * model has been on such days. The label names the days the values cover. No hour count: the SMARD
 * forecast is scored only on the hours SMARD published, so the values have different bases;
 * the backtest section below names them.
 * Under each value a bar in the colour of its line, as long as the value relative to the
 * largest of the three, so the smallest error stands out at a glance. It repeats the value,
 * so screen readers skip it.
 * `inputGaps`: the forecast shown was issued with missing inputs or served by the baseline.
 * The backtest assumes every input arrived on time, so from 1181 px up a note below the panel
 * says that the values were measured with complete inputs and points to the notice that
 * explains the day. It hangs below the panel and takes no space, so the panel has one height
 * whatever the day. Below 1181 px it is not drawn: the notice says the same, and nothing
 * there could hold its place without an empty band on every other day.
 */
const CAVEAT =
  'The backtest assumes complete inputs; this forecast had missing inputs (see the notice below).'

export function KeyFigures({
  backtest,
  inputGaps = false,
  dayType = null,
}: {
  backtest: BacktestMetrics | null
  inputGaps?: boolean
  dayType?: DayType | null | undefined
}) {
  // While the backtest loads, an invisible copy holds the place of the band, so the chart
  // does not move down when the values arrive.
  const pending = backtest === null
  const scope = backtest ? keyFigureScope(backtest, dayType) : null
  const metrics = MODELS.map((_, i) => scope?.metrics[i])
  const largest = Math.max(0, ...metrics.map((metric) => metric?.mape ?? 0))
  return (
    <div
      className={pending ? 'key-figures key-figures-pending' : 'key-figures'}
      aria-hidden={pending ? true : undefined}
    >
      <p className="key-figures-label">{scope?.label ?? 'Backtest MAPE'}</p>
      <dl>
        {MODELS.map((m, i) => {
          const metric = metrics[i]
          const share = metric && largest > 0 ? metric.mape / largest : 0
          return (
            <div key={m.key} className={`key-figure key-${m.key}`}>
              <dt>
                <span className={`row-key stroke-${m.key}`} aria-hidden="true" />
                {m.short}
              </dt>
              <dd>
                {pending ? '\u00a0' : metric ? formatPercent(metric.mape) : NOT_AVAILABLE}
                <span
                  className="kf-bar"
                  aria-hidden="true"
                  style={{ '--share': share.toFixed(3) } as CSSProperties}
                />
              </dd>
            </div>
          )
        })}
      </dl>
      {inputGaps ? <p className="key-figures-caveat">{CAVEAT}</p> : null}
    </div>
  )
}
