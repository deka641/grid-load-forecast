import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import type { Server } from 'node:http'
import { resolve } from 'node:path'

import * as fixtures from './fixtures.ts'
import { mockFixtureApi } from './mock.ts'
import { serveDist } from './server.ts'

/**
 * Text that sits straight on the page, over the soft colour pools of the body background and
 * the glow behind the hero, which axe cannot read: at least 4.5:1, or 3:1 for large text,
 * against both the lightest and the darkest point behind it, in both themes.
 */
const PORT = 8532
const DIST = resolve(import.meta.dirname, '..', 'dist')

let server: Server

test.beforeAll(async () => {
  server = await serveDist(DIST, PORT)
})

test.afterAll(async () => {
  await new Promise((done) => server.close(done))
})

interface Sample {
  text: string
  color: string
  large: boolean
  /** Contrast against the lightest and the darkest background behind the text. */
  lightest: number
  darkest: number
}

/**
 * The contrast of every visible text that sits straight on the page, against the lightest
 * and the darkest point of the background behind each of its lines. The background is
 * composed as the browser paints it: the page colour, the two radial pools of the body
 * (read from its computed background, each fading linearly from its colour at the centre to
 * none at its last stop), the radial glow behind the hero, and the load curve over the
 * hero, which counts at full tint over its whole box although its mask draws only a line and
 * a body that fades out below it.
 */
function bodyTextContrasts(page: Page): Promise<{ samples: Sample[]; range: number }> {
  return page.evaluate(() => {
    type Rgba = [number, number, number, number]
    // Computed colours come as rgb() and rgba() in 0 to 255, or as color(srgb ...) in 0 to 1
    // for the results of color-mix().
    const parse = (value: string): Rgba => {
      const numbers = (value.match(/-?[\d.]+(?:e-?\d+)?/g) ?? []).map(Number)
      const [r = 0, g = 0, b = 0, a = 1] = numbers
      return value.startsWith('color(srgb') ? [r, g, b, a] : [r / 255, g / 255, b / 255, a]
    }
    const over = (top: Rgba, below: Rgba): Rgba => [
      top[0] * top[3] + below[0] * (1 - top[3]),
      top[1] * top[3] + below[1] * (1 - top[3]),
      top[2] * top[3] + below[2] * (1 - top[3]),
      1,
    ]
    const luminance = ([r, g, b]: Rgba) => {
      const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
      return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
    }
    const ratio = (a: Rgba, b: Rgba) => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
      return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05)
    }

    /** A layer gives the colour it lays over the page at a point of the document. */
    type Layer = (x: number, y: number) => Rgba | null
    const layers: Layer[] = []
    const page = document.documentElement.getBoundingClientRect()
    const width = page.width
    const height = page.height
    // The body background is painted on the canvas, positioned on the root element. Its first
    // layer is painted last, so the list is read backwards.
    const pools = [
      ...getComputedStyle(document.body).backgroundImage.matchAll(
        /radial-gradient\(([\d.]+)px ([\d.]+)px at (-?[\d.]+)% (-?[\d.]+)%, (.+?\)), rgba\(0, 0, 0, 0\) ([\d.]+)%\)/g,
      ),
    ].reverse()
    for (const [, rx, ry, cx, cy, color, stop] of pools) {
      const fill = parse(color ?? '')
      const end = Number(stop) / 100
      const [centreX, centreY] = [(Number(cx) / 100) * width, (Number(cy) / 100) * height]
      layers.push((x, y) => {
        const distance = Math.hypot((x - centreX) / Number(rx), (y - centreY) / Number(ry))
        return distance >= end ? null : [fill[0], fill[1], fill[2], fill[3] * (1 - distance / end)]
      })
    }
    const eyebrow = document.querySelector('#forecast-title')
    if (eyebrow) {
      const glow = getComputedStyle(eyebrow, '::after')
      const curve = getComputedStyle(eyebrow, '::before')
      const origin = eyebrow.getBoundingClientRect()
      const left = origin.left + window.scrollX
      const top = origin.top + window.scrollY
      const glowColor = /closest-side, (.+?\)), rgba/.exec(glow.backgroundImage)?.[1]
      if (glowColor) {
        const fill = parse(glowColor)
        const [w, h] = [parseFloat(glow.width), parseFloat(glow.height)]
        const [cx, cy] = [left + parseFloat(glow.left) + w / 2, top + parseFloat(glow.top) + h / 2]
        layers.push((x, y) => {
          const distance = Math.hypot((x - cx) / (w / 2), (y - cy) / (h / 2))
          return distance >= 1 ? null : [fill[0], fill[1], fill[2], fill[3] * (1 - distance)]
        })
      }
      if (curve.display !== 'none' && curve.content !== 'none') {
        const fill = parse(curve.backgroundColor)
        const [w, h] = [parseFloat(curve.width), parseFloat(curve.height)]
        const x0 = left + origin.width - parseFloat(curve.right) - w
        const y0 = top + parseFloat(curve.top)
        layers.push((x, y) => (x >= x0 && x <= x0 + w && y >= y0 && y <= y0 + h ? fill : null))
      }
    }
    const plain = parse(getComputedStyle(document.body).backgroundColor)
    const background = (x: number, y: number) =>
      layers.reduce((below, layer) => {
        const top = layer(x, y)
        return top ? over(top, below) : below
      }, plain)

    // No ancestor paints a background under the text. An ancestor the text is placed
    // outside of, as the caveat below the key figure panel, does not count.
    const onBody = (element: Element) => {
      const box = element.getBoundingClientRect()
      for (let node: Element | null = element; node && node !== document.body;) {
        const style = getComputedStyle(node)
        const area = node.getBoundingClientRect()
        const under =
          box.left < area.right &&
          area.left < box.right &&
          box.top < area.bottom &&
          area.top < box.bottom
        if (under && (parse(style.backgroundColor)[3] > 0 || style.backgroundImage !== 'none')) {
          return false
        }
        node = node.parentElement
      }
      return true
    }
    const samples: Sample[] = []
    let lightestAll = plain
    let darkestAll = plain
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const element = node.parentElement
      const text = node.textContent?.trim() ?? ''
      if (!element || text === '' || element.closest('.visually-hidden, [aria-hidden="true"]')) {
        continue
      }
      const shown = element.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      if (!shown || !onBody(element)) {
        continue
      }
      const range = document.createRange()
      range.selectNodeContents(node)
      // The corners and the middle of every line of the text.
      const points = [...range.getClientRects()]
        .filter((line) => line.width > 1 && line.height > 1)
        .flatMap((line) => {
          const [x0, y0] = [line.left + window.scrollX, line.top + window.scrollY]
          const [x1, y1] = [x0 + line.width, y0 + line.height]
          return [
            [x0, y0],
            [x1, y0],
            [x0, y1],
            [x1, y1],
            [(x0 + x1) / 2, (y0 + y1) / 2],
          ] as const
        })
      if (points.length === 0) {
        continue
      }
      const behind = points
        .map(([x, y]) => background(x, y))
        .sort((a, b) => luminance(a) - luminance(b))
      const darkest = behind[0] ?? plain
      const lightest = behind[behind.length - 1] ?? plain
      if (luminance(lightest) > luminance(lightestAll)) lightestAll = lightest
      if (luminance(darkest) < luminance(darkestAll)) darkestAll = darkest
      const style = getComputedStyle(element)
      const color = parse(style.color)
      const size = parseFloat(style.fontSize)
      const weight = Number(style.fontWeight)
      samples.push({
        text: text.slice(0, 60),
        color: style.color,
        large: size >= 24 || (size >= 18.66 && weight >= 700),
        lightest: ratio(over(color, lightest), lightest),
        darkest: ratio(over(color, darkest), darkest),
      })
    }
    return { samples, range: ratio(lightestAll, darkestAll) }
  })
}

async function gapsOnStaleDay(page: Page) {
  await page.route('**/api/v1/forecasts?**', async (route) => {
    const day =
      new URL(route.request().url()).searchParams.get('delivery_day') ?? fixtures.LATEST_DAY
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify(fixtures.forecastDay(day, ['cutoff_hour_missing', 'lag_1d', 'lag_2d'])),
    })
  })
}

for (const scheme of ['light', 'dark'] as const) {
  test(`keeps text on the body background at 4.5:1 over its colour pools in ${scheme}`, async ({
    browser,
  }) => {
    const context = await browser.newContext({
      colorScheme: scheme,
      viewport: { width: 1440, height: 900 },
      timezoneId: 'Europe/Berlin',
      reducedMotion: 'reduce',
    })
    for (const day of ['normal', 'gaps on a stale day'] as const) {
      const page = await context.newPage()
      if (day === 'normal') {
        await mockFixtureApi(page)
      } else {
        await mockFixtureApi(page, {
          status: fixtures.staleForecastStatus(),
          days: fixtures.staleForecastDays(),
        })
        await gapsOnStaleDay(page)
      }
      await page.goto(`http://127.0.0.1:${String(PORT)}/`)
      await expect(page.locator('.headline')).toBeVisible()
      await expect(page.locator('.chart-canvas canvas')).toHaveCount(4)
      if (day !== 'normal') {
        await expect(page.locator('.stale-forecast')).toBeVisible()
        await expect(page.locator('.key-figures-caveat')).toBeVisible()
      }
      await page.evaluate(() => document.fonts.ready)
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 })
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(done)))
        const { samples, range } = await bodyTextContrasts(page)
        // The pools do change the background, and many texts sit on it.
        expect(range).toBeGreaterThan(1.05)
        expect(samples.length).toBeGreaterThan(20)
        if (day !== 'normal' && width > 1180) {
          expect(samples.some((s) => s.text.startsWith('The backtest assumes complete'))).toBe(true)
        }
        const failing = samples.filter((s) => Math.min(s.lightest, s.darkest) < (s.large ? 3 : 4.5))
        const lowest = (large: boolean) =>
          samples
            .filter((s) => s.large === large)
            .sort((a, b) => Math.min(a.lightest, a.darkest) - Math.min(b.lightest, b.darkest))[0]
        test.info().annotations.push({
          type: `lowest contrast, ${day} at ${String(width)} px`,
          description: JSON.stringify({ normal: lowest(false), large: lowest(true) }),
        })
        expect(
          failing,
          `${day} at ${String(width)} px ${JSON.stringify(failing, null, 1)}`,
        ).toEqual([])
      }
      await page.close()
    }
    await context.close()
  })
}
