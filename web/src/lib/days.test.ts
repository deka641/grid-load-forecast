import {
  coversFullDays,
  dataAgeSeconds,
  dayEndedAt,
  daysPhrase,
  dueDayAt,
  missingForecastDays,
  neighbours,
  nextForecast,
} from './days'

describe('days', () => {
  it('finds neighbours even for days missing from the list', () => {
    const days = ['2026-11-21', '2026-11-20', '2026-11-18']
    expect(neighbours(days, '2026-11-20')).toEqual({ older: '2026-11-18', newer: '2026-11-21' })
    expect(neighbours(days, '2026-11-19')).toEqual({ older: '2026-11-18', newer: '2026-11-20' })
    expect(neighbours(days, '2026-11-21')).toEqual({ older: '2026-11-20', newer: undefined })
    expect(neighbours([], '2026-11-21')).toEqual({ older: undefined, newer: undefined })
  })

  it('detects seven complete days', () => {
    const full = ['2026-11-14T00:00:00+01:00', '2026-11-20T23:00:00+01:00']
    expect(coversFullDays(full, '2026-11-14', '2026-11-20')).toBe(true)
    expect(
      coversFullDays(
        ['2026-11-14T00:00:00+01:00', '2026-11-20T13:00:00+01:00'],
        '2026-11-14',
        '2026-11-20',
      ),
    ).toBe(false)
    expect(coversFullDays([], '2026-11-14', '2026-11-20')).toBe(false)
  })

  it('ages the data by the time since the response', () => {
    expect(dataAgeSeconds(100, 1_000, 61_000)).toBe(160)
    expect(dataAgeSeconds(100, 61_000, 1_000)).toBe(100)
  })

  it('expects the forecast for the next day from 21:00 Berlin time', () => {
    expect(dueDayAt('2026-12-05T20:59:00+01:00', '21:00')).toBe('2026-12-05')
    expect(dueDayAt('2026-12-05T21:00:00+01:00', '21:00')).toBe('2026-12-06')
    expect(dueDayAt('2026-12-05T23:59:00+01:00', '21:00')).toBe('2026-12-06')
    expect(dueDayAt('2026-12-06T00:00:00+01:00', '21:00')).toBe('2026-12-06')
    // The Berlin day counts, not the UTC day: 23:30 UTC is 00:30 on the next day in Berlin.
    expect(dueDayAt('2026-12-04T23:30:00Z', '21:00')).toBe('2026-12-05')
    expect(dueDayAt('2026-12-05T19:59:00Z', '21:00')).toBe('2026-12-05')
    expect(dueDayAt('2026-12-05T20:00:00Z', '21:00')).toBe('2026-12-06')
    expect(dueDayAt('not a time', '21:00')).toBeNull()
  })

  it('names the next forecast and when it is expected', () => {
    const today = 'between 12:00 and 21:00 today'
    expect(nextForecast('2026-12-05T00:00:00+01:00')).toEqual({ day: '2026-12-06', when: today })
    expect(nextForecast('2026-12-05T11:59:00+01:00')).toEqual({ day: '2026-12-06', when: today })
    expect(nextForecast('2026-12-05T12:00:00+01:00')).toEqual({
      day: '2026-12-06',
      when: 'by 21:00 today',
    })
    expect(nextForecast('2026-12-05T20:59:00+01:00')).toEqual({
      day: '2026-12-06',
      when: 'by 21:00 today',
    })
    expect(nextForecast('2026-12-05T21:00:00+01:00')).toEqual({
      day: '2026-12-07',
      when: 'between 12:00 and 21:00 tomorrow',
    })
    expect(nextForecast('2026-12-05T23:59:00+01:00')?.day).toBe('2026-12-07')
    // Berlin time, not UTC: 11:30 UTC is 12:30 in Berlin.
    expect(nextForecast('2026-12-05T11:30:00Z')?.when).toBe('by 21:00 today')
    expect(nextForecast('not a time')).toBeNull()
  })

  it('tells whether a Berlin day has ended at an instant', () => {
    expect(dayEndedAt('2026-12-04', '2026-12-05T00:00:00+01:00')).toBe(true)
    expect(dayEndedAt('2026-12-05', '2026-12-05T23:59:00+01:00')).toBe(false)
    expect(dayEndedAt('2026-12-06', '2026-12-05T12:00:00+01:00')).toBe(false)
    // 23:30 UTC on 4 Dec is already 5 Dec in Berlin.
    expect(dayEndedAt('2026-12-04', '2026-12-04T23:30:00Z')).toBe(true)
    expect(dayEndedAt('2026-12-04', 'not a time')).toBe(false)
  })

  it('reads the due day in local time on both clock-change days', () => {
    // 29 Mar 2026 has 23 hours: 19:00 UTC is 21:00 in summer time.
    expect(dueDayAt('2026-03-29T18:59:00Z', '21:00')).toBe('2026-03-29')
    expect(dueDayAt('2026-03-29T19:00:00Z', '21:00')).toBe('2026-03-30')
    expect(dueDayAt('2026-03-28T20:00:00Z', '21:00')).toBe('2026-03-29')
    // 25 Oct 2026 has 25 hours: 20:00 UTC is 21:00 in winter time.
    expect(dueDayAt('2026-10-25T19:59:00Z', '21:00')).toBe('2026-10-25')
    expect(dueDayAt('2026-10-25T20:00:00Z', '21:00')).toBe('2026-10-26')
    expect(dueDayAt('2026-10-24T19:00:00Z', '21:00')).toBe('2026-10-25')
  })

  it('names the days after the newest forecast that have none', () => {
    // Stopped after the forecast for 1 Dec, started again on the morning of 5 Dec.
    expect(missingForecastDays('2026-12-01', '2026-12-05T10:00:00+01:00')).toEqual({
      first: '2026-12-02',
      last: '2026-12-05',
    })
    // Before 21:00 a newest forecast for today is the current one; from 21:00, tomorrow's is.
    expect(missingForecastDays('2026-12-05', '2026-12-05T20:59:00+01:00')).toBeNull()
    expect(missingForecastDays('2026-12-05', '2026-12-05T21:00:00+01:00')).toEqual({
      first: '2026-12-06',
      last: '2026-12-06',
    })
    // The forecast for tomorrow, issued after 12:00, is current all evening.
    expect(missingForecastDays('2026-12-06', '2026-12-05T13:00:00+01:00')).toBeNull()
    expect(missingForecastDays('2026-12-06', '2026-12-05T23:59:00+01:00')).toBeNull()
    // At midnight the newest forecast is for the new day.
    expect(missingForecastDays('2026-12-06', '2026-12-06T00:00:00+01:00')).toBeNull()
    expect(missingForecastDays('2026-12-05', '2026-12-06T00:00:00+01:00')).toEqual({
      first: '2026-12-06',
      last: '2026-12-06',
    })
    // Calendar days across the clock changes.
    expect(missingForecastDays('2026-03-28', '2026-03-29T19:00:00Z')).toEqual({
      first: '2026-03-29',
      last: '2026-03-30',
    })
    expect(missingForecastDays('2026-10-24', '2026-10-25T19:59:00Z')).toEqual({
      first: '2026-10-25',
      last: '2026-10-25',
    })
    expect(missingForecastDays('2026-12-01', 'not a time')).toBeNull()
  })

  it('puts a run of days into words', () => {
    expect(daysPhrase('2026-12-02', '2026-12-02')).toBe('Wed\u00a02\u00a0Dec\u00a02026')
    expect(daysPhrase('2026-12-02', '2026-12-03')).toBe(
      'Wed\u00a02\u00a0Dec\u00a02026 and Thu\u00a03\u00a0Dec\u00a02026',
    )
    expect(daysPhrase('2026-12-02', '2026-12-05')).toBe(
      'the 4 days from Wed\u00a02\u00a0Dec\u00a02026 to Sat\u00a05\u00a0Dec\u00a02026',
    )
    expect(daysPhrase('2026-10-24', '2026-10-26')).toBe(
      'the 3 days from Sat\u00a024\u00a0Oct\u00a02026 to Mon\u00a026\u00a0Oct\u00a02026',
    )
  })
})
