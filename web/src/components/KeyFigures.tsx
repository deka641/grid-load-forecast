import type { CSSProperties } from 'react'

import type { BacktestMetrics } from '../api/client'
import { NOT_AVAILABLE, formatPercent } from '../lib/format'
import { MODELS, findMetric } from '../lib/metrics'

/**
 * The overall backtest MAPE of each forecast, from the backtest the page loads anyway, so
 * the peak can be read against how accurate the model has been. No hour count: the SMARD
 * forecast is scored only on the hours SMARD published, so the values have different bases;
 * the backtest section below names them.
 * Under each value a bar in the colour of its line, as long as the value relative to the
 * largest of the three, so the smallest error stands out at a glance. It repeats the value,
 * so screen readers skip it.
 * `inputGaps`: the forecast shown was issued with missing inputs or served by the baseline.
 * The backtest assumes every input arrived on time, so a note under the values says that they
 * were measured with complete inputs and points to the notice that explains the day.
 * Nothing tells the loading hero whether the day has gaps, so on every other day an invisible
 * copy of the note holds its place where it sits inside the panel (up to 1180 px), and the
 * panel has one height whatever the day. From 1181 px up the note hangs below the panel
 * instead, and the copy is not drawn. The copy takes its text from an attribute, so it is no
 * text of the page.
 */
const CAVEAT =
  'The backtest assumes complete inputs; this forecast had missing inputs (see the notice below).'

export function KeyFigures({
  backtest,
  inputGaps = false,
}: {
  backtest: BacktestMetrics | null
  inputGaps?: boolean
}) {
  // While the backtest loads, an invisible copy holds the place of the band, so the chart
  // does not move down when the values arrive.
  const pending = backtest === null
  const metrics = MODELS.map((m) =>
    backtest ? findMetric(backtest, m.key, 'overall', 'all') : undefined,
  )
  const largest = Math.max(0, ...metrics.map((metric) => metric?.mape ?? 0))
  return (
    <div
      className={pending ? 'key-figures key-figures-pending' : 'key-figures'}
      aria-hidden={pending ? true : undefined}
    >
      <p className="key-figures-label">Backtest MAPE</p>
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
      {inputGaps ? (
        <p className="key-figures-caveat">{CAVEAT}</p>
      ) : (
        <p className="key-figures-caveat-space" aria-hidden="true" data-text={CAVEAT} />
      )}
    </div>
  )
}
