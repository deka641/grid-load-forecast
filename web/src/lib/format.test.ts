import { describeRun, describeRunIssues } from './format'

describe('describeRun', () => {
  it('puts the pipeline run status and mode into words', () => {
    expect(describeRun('ok', 'incremental')).toBe('succeeded, incremental run')
    expect(describeRun('partial', 'backfill')).toBe('partly succeeded, backfill run')
    expect(describeRun('failed', 'incremental')).toBe('failed, incremental run')
    expect(describeRun('aborted', 'incremental')).toBe('aborted, incremental run')
    expect(describeRun('running', 'backfill')).toBe('running, backfill run')
  })

  it('shows unknown values as they are', () => {
    expect(describeRun('queued', 'replay')).toBe('queued, replay')
  })
})

describe('describeRunIssues', () => {
  const labels = { price_day_ahead: 'Day-ahead price' }
  const time = (iso: string) => `at ${iso}`

  it('is null for a run without errors and warnings', () => {
    expect(describeRunIssues({ errors: 0, warnings: 0, issues: [] }, labels, time)).toBeNull()
  })

  it('names a source gap in words with the series label', () => {
    const run = {
      errors: 0,
      warnings: 1,
      issues: [
        {
          level: 'warning' as const,
          series: 'price_day_ahead',
          message: 'source gap: 96 quarter hours missing, first at 2026-11-20T23:00:00+00:00',
        },
      ],
    }
    expect(describeRunIssues(run, labels, time)).toBe(
      '1 warning; Day-ahead price: SMARD published no values for 96 quarter hours from at 2026-11-20T23:00:00+00:00',
    )
  })

  it('puts errors first and shows other messages as logged', () => {
    const run = {
      errors: 2,
      warnings: 3,
      issues: [{ level: 'error' as const, series: null, message: 'step failed: forecast' }],
    }
    expect(describeRunIssues(run, labels, time)).toBe('2 errors, 3 warnings; step failed: forecast')
  })

  it('shows a skipped forecast, a warning of the run itself, without a series', () => {
    const message =
      'forecast for 2026-12-02 skipped: no load value in the 24 hours before the cutoff'
    const run = {
      errors: 0,
      warnings: 1,
      issues: [{ level: 'warning' as const, series: null, message }],
    }
    expect(describeRunIssues(run, labels, time)).toBe(`1 warning; ${message}`)
  })

  it('keeps an unknown series key and copes without listed issues', () => {
    const run = {
      errors: 1,
      warnings: 0,
      issues: [{ level: 'error' as const, series: 'gen_new', message: 'HTTP 404' }],
    }
    expect(describeRunIssues(run, labels, time)).toBe('1 error; gen_new: HTTP 404')
    expect(describeRunIssues({ errors: 1, warnings: 0, issues: [] }, labels, time)).toBe('1 error')
  })
})
