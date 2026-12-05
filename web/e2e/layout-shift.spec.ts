import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import type { Server } from 'node:http'
import { resolve } from 'node:path'

import * as fixtures from './fixtures.ts'
import { mockFixtureApi } from './mock.ts'
import { serveDist } from './server.ts'

/** The page must not move when the loading placeholders give way to the content. */
const PORT = 8532
const DIST = resolve(import.meta.dirname, '..', 'dist')
/** A tenth of the "good" limit of the Core Web Vitals: the page should not move at all. */
const LIMIT = 0.01

let server: Server

test.beforeAll(async () => {
  server = await serveDist(DIST, PORT)
})

test.afterAll(async () => {
  await new Promise((done) => server.close(done))
})

interface Shift {
  value: number
  sources: string[]
}

/** Record layout shifts from before the page runs any code of its own. */
async function recordShifts(page: Page) {
  await page.addInitScript(() => {
    const store: { value: number; sources: string[] }[] = []
    ;(window as unknown as { __shifts: typeof store }).__shifts = store
    const name = (node: Node | null) => {
      if (!(node instanceof Element)) {
        return String(node?.nodeName)
      }
      const classes = [...node.classList].slice(0, 2).join('.')
      const tag = node.tagName.toLowerCase()
      return classes === '' ? tag : `${tag}.${classes}`
    }
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const shift = entry as PerformanceEntry & {
          value: number
          hadRecentInput: boolean
          sources?: { node: Node | null }[]
        }
        if (!shift.hadRecentInput) {
          store.push({
            value: Number(shift.value.toFixed(4)),
            sources: (shift.sources ?? []).map((source) => name(source.node)),
          })
        }
      }
    }).observe({ type: 'layout-shift', buffered: true })
  })
}

async function shifts(page: Page): Promise<Shift[]> {
  return page.evaluate(() => (window as unknown as { __shifts: Shift[] }).__shifts)
}

function hold() {
  let release: () => void = () => undefined
  const promise = new Promise<void>((done) => {
    release = done
  })
  return { promise, release }
}

/** Two frames, so that a layout change is painted and reported. */
async function settle(page: Page) {
  await page.evaluate(
    () =>
      new Promise((done) => {
        requestAnimationFrame(() => requestAnimationFrame(done))
      }),
  )
}

type Path = 'fresh' | 'stale' | 'stale forecast' | 'first start' | 'failed status'

const CASES: readonly { path: Path; timing: 'delayed' | 'instant' }[] = [
  { path: 'fresh', timing: 'delayed' },
  { path: 'fresh', timing: 'instant' },
  { path: 'stale', timing: 'delayed' },
  { path: 'stale forecast', timing: 'delayed' },
  { path: 'first start', timing: 'delayed' },
  { path: 'failed status', timing: 'delayed' },
]

/** What the page shows once it has loaded on each path. */
async function loaded(page: Page, path: Path) {
  if (path === 'first start') {
    await expect(page.locator('.empty-state')).toBeVisible()
    return
  }
  if (path === 'failed status') {
    // The status query retries twice before it gives up.
    await expect(page.getByText(/^Could not load the status/)).toBeVisible({ timeout: 20_000 })
    return
  }
  if (path === 'stale') {
    await expect(page.locator('.stale-banner')).toBeVisible()
  }
  if (path === 'stale forecast') {
    await expect(page.locator('.stale-forecast')).toBeVisible()
  }
  await expect(page.locator('.headline')).toBeVisible()
  await expect(page.locator('.chart-canvas canvas')).toHaveCount(4)
}

const SNAPSHOT_PATHS = ['/api/v1/forecasts', '/api/v1/backtest/metrics', '/api/v1/actuals']

/** Sum of the shifts recorded after the first `from`, reported on the test. */
async function totalShift(page: Page, from = 0): Promise<{ total: number; recorded: Shift[] }> {
  const recorded = (await shifts(page)).slice(from)
  const total = recorded.reduce((sum, shift) => sum + shift.value, 0)
  test.info().annotations.push({
    type: 'layout shift',
    description: `${total.toFixed(4)} ${JSON.stringify(recorded)}`,
  })
  return { total, recorded }
}

for (const scheme of ['light', 'dark'] as const) {
  for (const width of [1440, 390, 320]) {
    for (const days of ['loaded', 'failing'] as const) {
      test(`keeps the layout in place when the data fails and Retry brings it, with the day list ${days}, in ${scheme} at ${String(width)} px`, async ({
        browser,
      }) => {
        const context = await browser.newContext({
          colorScheme: scheme,
          viewport: { width, height: 900 },
          deviceScaleFactor: width < 600 ? 2 : 1,
          timezoneId: 'Europe/Berlin',
        })
        const page = await context.newPage()
        const failing = new Set(
          days === 'failing' ? [...SNAPSHOT_PATHS, '/api/v1/forecasts/days'] : SNAPSHOT_PATHS,
        )
        let answer = hold()
        await recordShifts(page)
        await mockFixtureApi(page, { failing, dataHold: answer.promise })
        await page.goto(`http://127.0.0.1:${String(PORT)}/`)
        await expect(page.getByText('Loading generation data')).toBeVisible()
        await page.evaluate(() => document.fonts.ready)
        await settle(page)
        // From here on: the loading page itself is covered by the loading tests below, and at
        // 320 px the header moves once when the web fonts replace the fallback font.
        const start = (await shifts(page)).length
        answer.release()

        // The client retries a 500 twice; then one notice reports every failed section.
        const alert = page.getByRole('alert')
        await expect(alert).toHaveCount(1, { timeout: 20_000 })
        await expect(page.locator('.shared-failure')).toHaveCount(3)
        if (days === 'failing') {
          await expect(alert).toContainText('the list of forecast days')
          await expect(
            page.getByText('The list of forecast days could not be loaded; see the notice above.'),
          ).toBeVisible()
        }
        await page.evaluate(() => document.fonts.ready)
        await settle(page)
        expect((await totalShift(page, start)).total).toBeLessThan(LIMIT)

        // Retry is answered well after the click, so the browser counts any shift it causes.
        failing.clear()
        answer = hold()
        await mockFixtureApi(page, { dataHold: answer.promise })
        await alert.getByRole('button', { name: 'Retry' }).click()
        await page.waitForTimeout(800)
        answer.release()
        await expect(page.locator('.headline')).toBeVisible()
        await expect(page.locator('.chart-canvas canvas')).toHaveCount(4)
        await page.evaluate(() => document.fonts.ready)
        await settle(page)
        const { total, recorded } = await totalShift(page, start)
        expect(total, JSON.stringify(recorded)).toBeLessThan(LIMIT)
        await context.close()
      })
    }
  }
}

for (const scheme of ['light', 'dark'] as const) {
  for (const width of [1440, 1024, 390]) {
    for (const { path, timing } of CASES) {
      test(`keeps the layout in place while the page loads on the ${path} path with ${timing} answers in ${scheme} at ${String(width)} px`, async ({
        browser,
      }) => {
        const context = await browser.newContext({
          colorScheme: scheme,
          viewport: { width, height: 900 },
          deviceScaleFactor: width < 600 ? 2 : 1,
          timezoneId: 'Europe/Berlin',
        })
        const page = await context.newPage()
        const status = hold()
        const data = hold()
        await recordShifts(page)
        await mockFixtureApi(page, {
          ...(timing === 'delayed' ? { statusHold: status.promise, dataHold: data.promise } : {}),
          ...(path === 'stale' ? { status: fixtures.status(8 * 3600) } : {}),
          ...(path === 'stale forecast'
            ? { status: fixtures.staleForecastStatus(), days: fixtures.staleForecastDays() }
            : {}),
          ...(path === 'first start' ? { status: fixtures.statusBeforeFirstSnapshot() } : {}),
          statusFails: path === 'failed status',
        })
        await page.goto(`http://127.0.0.1:${String(PORT)}/`)

        if (timing === 'delayed') {
          // First the status arrives, then the data of the sections, each after a wait.
          // No screenshots here: a full page capture resizes the viewport, and the browser
          // then leaves out the shifts that follow.
          await expect(page.getByText('Loading status')).toBeVisible()
          await page.evaluate(() => document.fonts.ready)
          await settle(page)
          status.release()
          if (path === 'fresh' || path === 'stale' || path === 'stale forecast') {
            await expect(page.getByText('Loading generation data')).toBeVisible()
            await settle(page)
          }
          data.release()
        }
        await loaded(page, path)
        await page.evaluate(() => document.fonts.ready)
        await settle(page)

        const recorded = await shifts(page)
        // All shifts added up, which is never less than the windowed CLS of the browser.
        const total = recorded.reduce((sum, shift) => sum + shift.value, 0)
        test.info().annotations.push({
          type: 'layout shift',
          description: `${total.toFixed(4)} ${JSON.stringify(recorded)}`,
        })
        expect(total, JSON.stringify(recorded)).toBeLessThan(LIMIT)
        await context.close()
      })
    }
  }
}

/** Below this the swap from the fallback faces to the web fonts moves the page by a pixel or two. */
const FONT_LIMIT = 0.02

for (const scheme of ['light', 'dark'] as const) {
  for (const width of [1440, 390, 320]) {
    test(`keeps the layout in place when the web fonts arrive late in ${scheme} at ${String(width)} px`, async ({
      browser,
    }) => {
      const context = await browser.newContext({
        colorScheme: scheme,
        viewport: { width, height: 900 },
        deviceScaleFactor: width < 600 ? 2 : 1,
        timezoneId: 'Europe/Berlin',
      })
      const page = await context.newPage()
      await recordShifts(page)
      await mockFixtureApi(page)
      // Every font file arrives half a second late, after the data: the page is first drawn
      // in the metric-matched fallback faces and then swaps to Barlow.
      let delayed = 0
      await page.route('**/*.woff2', async (route) => {
        delayed += 1
        await new Promise((done) => setTimeout(done, 500))
        await route.continue()
      })
      await page.goto(`http://127.0.0.1:${String(PORT)}/`)
      await loaded(page, 'fresh')
      await page.evaluate(() => document.fonts.ready)
      expect(
        await page.evaluate(() => document.fonts.check('600 1em "Barlow Semi Condensed"')),
      ).toBe(true)
      await settle(page)
      expect(delayed).toBeGreaterThan(0)
      const { total, recorded } = await totalShift(page)
      expect(total, JSON.stringify(recorded)).toBeLessThan(FONT_LIMIT)
      await context.close()
    })
  }
}

/** On a day with input gaps the hero must not grow when the forecast arrives. */
const GAP_LIMIT = 0.005

for (const served of ['lightgbm', 'baseline_week'] as const) {
  for (const width of [1440, 390]) {
    test(`keeps the layout in place on a day with input gaps served by ${served} at ${String(width)} px`, async ({
      browser,
    }) => {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        deviceScaleFactor: width < 600 ? 2 : 1,
        timezoneId: 'Europe/Berlin',
      })
      const page = await context.newPage()
      const data = hold()
      await recordShifts(page)
      await mockFixtureApi(page, { dataHold: data.promise })
      // Registered last, so it answers the forecast requests in place of the fixture mock.
      await page.route('**/api/v1/forecasts?**', async (route) => {
        await data.promise
        const day =
          new URL(route.request().url()).searchParams.get('delivery_day') ?? fixtures.LATEST_DAY
        const checks = ['cutoff_hour_missing', 'lag_1d', 'lag_2d']
        await route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify(fixtures.forecastDay(day, checks, served)),
        })
      })
      await page.goto(`http://127.0.0.1:${String(PORT)}/`)
      await expect(page.getByText('Loading generation data')).toBeVisible()
      await page.evaluate(() => document.fonts.ready)
      await settle(page)
      const start = (await shifts(page)).length
      data.release()
      await loaded(page, 'fresh')
      // From 1181 px up the note hangs below the panel; below that only the notice says it.
      const caveat = page.locator('.key-figures-caveat')
      await (width > 1180 ? expect(caveat).toBeVisible() : expect(caveat).toBeHidden())
      await expect(page.locator('.forecast-body .notice-warn')).toContainText(
        'The backtest figures assume complete inputs.',
      )
      await settle(page)
      const { total, recorded } = await totalShift(page, start)
      expect(total, JSON.stringify(recorded)).toBeLessThan(GAP_LIMIT)
      await context.close()
    })
  }
}

for (const width of [1440, 390]) {
  test(`keeps the key figure frame of the loading hero when the forecast fails at ${String(width)} px`, async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      deviceScaleFactor: width < 600 ? 2 : 1,
      timezoneId: 'Europe/Berlin',
    })
    const page = await context.newPage()
    const data = hold()
    await recordShifts(page)
    await mockFixtureApi(page, { dataHold: data.promise, failing: new Set(['/api/v1/forecasts']) })
    await page.goto(`http://127.0.0.1:${String(PORT)}/`)
    await expect(page.getByText('Loading generation data')).toBeVisible()
    await page.evaluate(() => document.fonts.ready)
    await settle(page)
    const frame = page.locator('.forecast-hero .key-figures')
    const loading = await frame.boundingBox()
    const start = (await shifts(page)).length
    data.release()
    await expect(page.getByText(/^Could not load the forecast/)).toBeVisible({ timeout: 20_000 })
    await settle(page)
    expect(await frame.evaluate((node) => getComputedStyle(node).visibility)).toBe('visible')
    expect(await frame.boundingBox()).toEqual(loading)
    const { total, recorded } = await totalShift(page, start)
    expect(total, JSON.stringify(recorded)).toBe(0)
    await context.close()
  })
}

for (const width of [1181, 1300, 1440]) {
  test(`keeps the caveat clear of the skipped-days note on the first day after a gap at ${String(width)} px`, async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      timezoneId: 'Europe/Berlin',
    })
    const page = await context.newPage()
    const data = hold()
    await recordShifts(page)
    // No forecasts for the four days before the newest, which has input gaps.
    const gap = new Set([1, 2, 3, 4].map((n) => fixtures.addDays(fixtures.LATEST_DAY, -n)))
    await mockFixtureApi(page, {
      dataHold: data.promise,
      days: fixtures.forecastDays().filter((day) => !gap.has(day)),
    })
    await page.route('**/api/v1/forecasts?**', async (route) => {
      await data.promise
      const day =
        new URL(route.request().url()).searchParams.get('delivery_day') ?? fixtures.LATEST_DAY
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify(fixtures.forecastDay(day, ['cutoff_hour_missing', 'lag_1d'])),
      })
    })
    await page.goto(`http://127.0.0.1:${String(PORT)}/`)
    await expect(page.getByText('Loading generation data')).toBeVisible()
    await page.evaluate(() => document.fonts.ready)
    await settle(page)
    const start = (await shifts(page)).length
    data.release()
    await loaded(page, 'fresh')
    const note = page.locator('#skipped-days-note')
    const caveat = page.locator('.key-figures-caveat')
    await expect(note).toBeVisible()
    await expect(caveat).toBeVisible()
    await settle(page)
    const a = await note.boundingBox()
    const b = await caveat.boundingBox()
    expect(a && b).toBeTruthy()
    if (a && b) {
      const apart =
        a.x + a.width <= b.x ||
        b.x + b.width <= a.x ||
        a.y + a.height <= b.y ||
        b.y + b.height <= a.y
      expect(apart, JSON.stringify({ note: a, caveat: b })).toBe(true)
    }
    const { total, recorded } = await totalShift(page, start)
    expect(total, JSON.stringify(recorded)).toBeLessThan(GAP_LIMIT)
    await context.close()
  })
}

for (const width of [390]) {
  test(`keeps the chart frame in place when the day list with a gap arrives before the forecast at ${String(width)} px`, async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      deviceScaleFactor: 2,
      timezoneId: 'Europe/Berlin',
    })
    const page = await context.newPage()
    const status = hold()
    const list = hold()
    const forecast = hold()
    await recordShifts(page)
    // No forecast for the day before the newest, so the day list brings the skipped-days note.
    const gap = fixtures.addDays(fixtures.LATEST_DAY, -1)
    await mockFixtureApi(page, {
      statusHold: status.promise,
      days: fixtures.forecastDays().filter((day) => day !== gap),
    })
    await page.route('**/api/v1/forecasts/days**', async (route) => {
      await list.promise
      await route.fallback()
    })
    await page.route('**/api/v1/forecasts?**', async (route) => {
      await forecast.promise
      await route.fallback()
    })
    await page.goto(`http://127.0.0.1:${String(PORT)}/`)
    await expect(page.getByText('Loading status')).toBeVisible()
    await page.evaluate(() => document.fonts.ready)
    await settle(page)
    const start = (await shifts(page)).length
    status.release()
    await expect(page.getByText('Loading forecast')).toBeVisible()
    await settle(page)
    // The day list arrives while the chart frame waits for the forecast: the race of the live
    // page, where the list answers first.
    list.release()
    await expect(page.locator('.day-selector')).toBeVisible()
    await settle(page)
    forecast.release()
    await loaded(page, 'fresh')
    await expect(page.locator('#skipped-days-note')).toBeVisible()
    await settle(page)
    const { total, recorded } = await totalShift(page, start)
    expect(total, JSON.stringify(recorded)).toBeLessThan(LIMIT)
    await context.close()
  })
}
