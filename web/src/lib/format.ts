/** Values are MWh per hour, which equals the average power in MW. */
export function toGW(mwh: number): number {
  return mwh / 1000
}

export function formatGW(mwh: number, decimals = 1): string {
  return `${toGW(mwh).toFixed(decimals)} GW`
}

export function formatPercent(value: number, decimals = 1): string {
  return `${value.toFixed(decimals)}\u00a0%`
}

export function formatPrice(value: number): string {
  return `${value.toFixed(2)} EUR/MWh`
}

export const NOT_AVAILABLE = 'n/a'

const RUN_STATUS: Record<string, string> = {
  ok: 'succeeded',
  partial: 'partly succeeded',
  failed: 'failed',
  aborted: 'aborted',
  running: 'running',
}

const RUN_MODE: Record<string, string> = {
  incremental: 'incremental run',
  backfill: 'backfill run',
}

/** Plain words for the pipeline run; an unknown value is shown as it is. */
export function describeRun(status: string, mode: string): string {
  return `${RUN_STATUS[status] ?? status}, ${RUN_MODE[mode] ?? mode}`
}

export interface RunIssues {
  errors: number
  warnings: number
  issues: { level: 'error' | 'warning'; series: string | null; message: string }[]
}

const SOURCE_GAP = /^source gap: (\d+) quarter hours missing, first at (\S+)$/

function plural(count: number, word: string): string {
  return `${String(count)} ${word}${count === 1 ? '' : 's'}`
}

/**
 * Short reason for a pipeline run: the counts and the first issue with its series
 * label. A source gap is put into words, other messages are shown as logged. Null
 * when the run logged neither errors nor warnings.
 */
export function describeRunIssues(
  run: RunIssues,
  labels: Record<string, string>,
  formatTime: (iso: string) => string,
): string | null {
  const counts = [
    run.errors > 0 ? plural(run.errors, 'error') : null,
    run.warnings > 0 ? plural(run.warnings, 'warning') : null,
  ].filter((part) => part !== null)
  if (counts.length === 0) {
    return null
  }
  const first = run.issues.at(0)
  if (!first) {
    return counts.join(', ')
  }
  const gap = SOURCE_GAP.exec(first.message)
  const text =
    gap?.[1] && gap[2]
      ? `SMARD published no values for ${gap[1]} quarter hours from ${formatTime(gap[2])}`
      : first.message
  const series = first.series === null ? '' : `${labels[first.series] ?? first.series}: `
  return `${counts.join(', ')}; ${series}${text}`
}
