import type { ForecastRunInfo } from '../api/client'
import { hasInputGaps, joinWords, loadMissingAfter, missingInputs } from './degraded'

describe('joinWords', () => {
  it('joins one, two and more words', () => {
    expect(joinWords([])).toBe('')
    expect(joinWords(['a'])).toBe('a')
    expect(joinWords(['a', 'b'])).toBe('a and b')
    expect(joinWords(['a', 'b', 'c'])).toBe('a, b and c')
  })
})

describe('missingInputs', () => {
  it('names every documented check in plain words', () => {
    expect(
      missingInputs([
        'coverage_168h',
        'mean_168h',
        'lag_14d',
        'lag_2d',
        'cutoff_hour_missing',
        'mean_24h',
        'lag_1d',
        'lag_7d',
      ]),
    ).toEqual([
      'the load of the last hour before the cutoff (09:00 to 10:00 on the day before)',
      'for some hours, the load of the same hour one, two, seven and 14 days earlier',
      'the mean load of the 24 and 168 hours before the cutoff',
      'more than 10\u00a0% of the load values of the 168 hours before the cutoff',
    ])
  })

  it('uses the singular for one day only', () => {
    expect(missingInputs(['lag_1d'])).toEqual([
      'for some hours, the load of the same hour one day earlier',
    ])
    expect(missingInputs(['lag_7d'])).toEqual([
      'for some hours, the load of the same hour seven days earlier',
    ])
    expect(missingInputs(['mean_168h'])).toEqual([
      'the mean load of the 168 hours before the cutoff',
    ])
  })

  it('sums up unknown checks generically and ignores repeats', () => {
    expect(missingInputs(['weather_feed', 'weather_feed', '<b>x</b>'])).toEqual([
      'some of its input data',
    ])
    expect(missingInputs(['lag_1d', 'lag_1d', 'something_new'])).toEqual([
      'for some hours, the load of the same hour one day earlier',
      'other input data',
    ])
  })

  it('returns nothing without checks', () => {
    expect(missingInputs(null)).toEqual([])
    expect(missingInputs(undefined)).toEqual([])
    expect(missingInputs([])).toEqual([])
  })
})

function run(extra: Partial<ForecastRunInfo>): ForecastRunInfo {
  return {
    run_id: 'fc',
    issued_at: '2026-11-20T12:00:00+01:00',
    created_at: '2026-11-20T20:05:00+01:00',
    ...extra,
  }
}

describe('hasInputGaps', () => {
  it('is true for a degraded run or a day served by the baseline', () => {
    expect(hasInputGaps(run({ degraded: true, served_model: 'lightgbm' }))).toBe(true)
    expect(hasInputGaps(run({ degraded: false, served_model: 'baseline_week' }))).toBe(true)
    expect(hasInputGaps(run({ degraded: null, served_model: 'baseline_week' }))).toBe(true)
    expect(hasInputGaps(run({ degraded: false, served_model: 'lightgbm' }))).toBe(false)
    expect(hasInputGaps(run({ degraded: null, served_model: null }))).toBe(false)
    expect(hasInputGaps(run({}))).toBe(false)
    expect(hasInputGaps(undefined)).toBe(false)
  })
})

describe('loadMissingAfter', () => {
  const stalled = ['cutoff_hour_missing', 'lag_1d']
  const after = (last: string | null | undefined, checks: string[] | null = stalled) =>
    loadMissingAfter(
      run(
        last === undefined
          ? { degraded_checks: checks }
          : { degraded_checks: checks, last_load_ts: last },
      ),
    )

  it('names the end of the newest load hour after a stall', () => {
    expect(after('2026-11-20T01:00:00+01:00')).toBe(
      '02:00 (UTC+1) on Fri\u00a020\u00a0Nov\u00a02026',
    )
    // The newest hour can lie on an earlier day.
    expect(after('2026-11-19T23:00:00+01:00')).toBe(
      '00:00 (UTC+1) on Fri\u00a020\u00a0Nov\u00a02026',
    )
  })

  it('follows the clock changes', () => {
    expect(after('2026-03-29T01:00:00+01:00')).toBe(
      '03:00 (UTC+2) on Sun\u00a029\u00a0Mar\u00a02026',
    )
    expect(after('2026-10-25T01:00:00+02:00')).toBe(
      '02:00 (UTC+2) on Sun\u00a025\u00a0Oct\u00a02026',
    )
    expect(after('2026-10-25T02:00:00+02:00')).toBe(
      '02:00 (UTC+1) on Sun\u00a025\u00a0Oct\u00a02026',
    )
  })

  it('names nothing when the hour before the cutoff was present', () => {
    // A gap in older history: the newest hour is 09:00 to 10:00, as by design.
    expect(after('2026-11-20T09:00:00+01:00', ['lag_14d'])).toBeNull()
    expect(after('2026-11-20T09:00:00+01:00', [])).toBeNull()
  })

  it('names nothing when the run does not carry the newest hour', () => {
    expect(after(null)).toBeNull()
    expect(after(undefined)).toBeNull()
    expect(after('yesterday')).toBeNull()
    expect(after('2026-11-20T01:00:00+01:00', null)).toBeNull()
  })
})
