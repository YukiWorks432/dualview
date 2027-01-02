import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { expect, test } from '@playwright/test'

declare global {
  interface Window {
    __differenceRegionsTestCounters: {
      analysisRequests: number
      mediaSourceDraws: number
    }
  }
}

async function uploadToTrack(
  page: import('@playwright/test').Page,
  label: string,
  fileName: string,
) {
  const chooserReady = page.waitForEvent('filechooser')
  await page.getByText(label, { exact: true }).last().click()
  const chooser = await chooserReady
  await chooser.setFiles(path.join(process.cwd(), 'e2e', 'fixtures', fileName))
}

async function overlaysStayAlignedWithSources(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const overlays = Array.from(
      document.querySelectorAll('[data-testid="difference-regions-overlay"]'),
    )
    const sources = [
      document.querySelector('video[data-track="a"]'),
      document.querySelector('canvas[data-track="b"]'),
    ]
    if (overlays.length !== 2 || sources.length !== 2) return false

    return sources.every((source, index) => {
      const overlay = overlays[index]
      if (
        !(overlay instanceof SVGSVGElement) ||
        (!(source instanceof HTMLVideoElement) && !(source instanceof HTMLCanvasElement))
      ) {
        return false
      }

      const overlayBounds = overlay.getBoundingClientRect()
      const sourceBounds = source.getBoundingClientRect()
      return (
        Math.abs(overlayBounds.x - sourceBounds.x) < 1 &&
        Math.abs(overlayBounds.y - sourceBounds.y) < 1 &&
        Math.abs(overlayBounds.width - sourceBounds.width) < 1 &&
        Math.abs(overlayBounds.height - sourceBounds.height) < 1
      )
    })
  })
}

async function observeRegionAnalysis(page: import('@playwright/test').Page) {
  await page.addInitScript(() => {
    const counters = { analysisRequests: 0, mediaSourceDraws: 0 }
    Object.defineProperty(window, '__differenceRegionsTestCounters', { value: counters })

    const mediaFrameContexts = new WeakSet<CanvasRenderingContext2D>()
    const originalDrawImage = CanvasRenderingContext2D.prototype.drawImage
    Object.defineProperty(CanvasRenderingContext2D.prototype, 'drawImage', {
      configurable: true,
      value: function (this: CanvasRenderingContext2D, ...args: unknown[]) {
        const source = args[0]
        if (
          (source instanceof HTMLVideoElement || source instanceof HTMLCanvasElement) &&
          (source.dataset.track === 'a' || source.dataset.track === 'b')
        ) {
          mediaFrameContexts.add(this)
        }
        return Reflect.apply(originalDrawImage, this, args)
      },
    })

    const originalGetImageData = CanvasRenderingContext2D.prototype.getImageData
    Object.defineProperty(CanvasRenderingContext2D.prototype, 'getImageData', {
      configurable: true,
      value: function (this: CanvasRenderingContext2D, ...args: number[]) {
        if (mediaFrameContexts.delete(this)) counters.mediaSourceDraws += 1
        return Reflect.apply(originalGetImageData, this, args)
      },
    })

    const differenceWorkers = new WeakSet<Worker>()
    const NativeWorker = window.Worker
    window.Worker = new Proxy(NativeWorker, {
      construct(target, args, newTarget) {
        const worker = Reflect.construct(target, args, newTarget) as Worker
        if (String(args[0]).includes('frameDifference.worker')) differenceWorkers.add(worker)
        return worker
      },
    })

    const originalWorkerPostMessage = Worker.prototype.postMessage
    Object.defineProperty(Worker.prototype, 'postMessage', {
      configurable: true,
      value: function (message: unknown, ...transfer: unknown[]) {
        if (
          differenceWorkers.has(this) &&
          typeof message === 'object' &&
          message !== null &&
          'type' in message
        ) {
          if ((message as { type?: unknown }).type === 'analyze') {
            counters.analysisRequests += 1
          }
        }
        return Reflect.apply(originalWorkerPostMessage, this, [message, ...transfer])
      },
    })
  })
}

test('ProRes は両方の原画を差分枠の画素読み出しより先に表示する', async ({ page }) => {
  await observeRegionAnalysis(page)
  await page.goto('/')
  await page.getByRole('tab', { name: 'Side by Side comparison mode' }).click()
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()
  await uploadToTrack(page, 'Media A', 'playback-colors.mov')
  await uploadToTrack(page, 'Media B', 'difference-b.mov')
  await page.getByRole('button', { name: 'Open difference review' }).click()
  const row = page.getByRole('option', { name: /00:00\.00/ }).first()
  await expect(row.locator('img')).toHaveCount(3)
  const overlays = page.getByTestId('difference-regions-overlay')
  await expect(overlays).toHaveCount(2)

  // 経過ミリ秒には依存せず、選択した2枚が揃った最初の描画更新で調べる。
  const handoff = await row.evaluate((item: HTMLElement) => {
    const sources = Array.from(document.querySelectorAll<HTMLCanvasElement>('canvas[data-track]'))
    const old = sources.map((source) => source.dataset.framePresentedGeneration)
    const counters = window.__differenceRegionsTestCounters
    const before = counters.mediaSourceDraws
    const preview = () => document.querySelector('[aria-label="Cached difference preview"]')
    let loading = false
    const observer = new MutationObserver(() => {
      if (preview()) loading = true
    })
    observer.observe(document.body, { childList: true, subtree: true })
    item.click()
    return new Promise((resolve) => {
      const check = () => {
        if (
          sources.every(
            ({ dataset }, i) =>
              dataset.frameReady === 'true' &&
              dataset.framePresentedGeneration !== old[i] &&
              dataset.framePresentedGeneration === dataset.frameSeekGeneration,
          )
        ) {
          observer.disconnect()
          resolve({
            tracks: sources.map((source) => source.dataset.track).sort(),
            loading,
            preview: !!preview(),
            reads: counters.mediaSourceDraws - before,
          })
        } else requestAnimationFrame(check)
      }
      requestAnimationFrame(check)
    })
  })
  expect(handoff).toEqual({ tracks: ['a', 'b'], loading: true, preview: false, reads: 0 })
  await expect(overlays).toHaveCount(2)
})

test('shows difference regions only while playback is paused', async ({ page }) => {
  await observeRegionAnalysis(page)

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.keyboard.press('Digit1')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()

  await uploadToTrack(page, 'Media A', 'difference-a.webm')
  await uploadToTrack(page, 'Media B', 'difference-b.mov')
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible({ timeout: 60_000 })

  const nextDifference = page.getByRole('button', { name: 'Next highlighted interval' })
  await expect(nextDifference).toBeEnabled()
  await nextDifference.click()

  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const highlightingToggle = page.getByRole('button', { name: /Highlighting On/ })
  await expect(highlightingToggle).toHaveAttribute('aria-pressed', 'true')

  const overlay = page.getByTestId('difference-regions-overlay')
  const videoA = page.locator('video[data-track="a"]').first()
  const proResB = page.locator('canvas[data-track="b"]').first()
  await expect(videoA).toHaveAttribute('data-frame-presented-supported', 'true')
  await expect(videoA).toHaveAttribute('data-frame-ready', 'true', { timeout: 10_000 })
  await expect(videoA).toHaveAttribute('data-frame-presented-media-time', /.+/)
  await expect(proResB).toHaveAttribute('data-frame-ready', 'true', { timeout: 10_000 })
  await expect(proResB).toHaveAttribute('data-frame-requested-media-time', /.+/)

  const initialSeekGeneration = Number(
    await videoA.getAttribute('data-frame-presented-seek-generation'),
  )
  await expect(overlay.first()).toBeVisible({ timeout: 10_000 })

  for (let index = 0; index < 8; index += 1) {
    await page.getByTitle('Next frame (→)').click()
  }
  await expect
    .poll(
      () =>
        videoA.evaluate((video: HTMLVideoElement) => {
          const presentedTime = Number(video.dataset.framePresentedCurrentTime)
          return (
            video.dataset.frameReady === 'true' &&
            Number.isFinite(presentedTime) &&
            Math.abs(presentedTime - video.currentTime) <= 0.01
          )
        }),
      { timeout: 10_000 },
    )
    .toBe(true)
  await expect
    .poll(async () => Number(await videoA.getAttribute('data-frame-presented-seek-generation')))
    .toBeGreaterThan(initialSeekGeneration)
  await expect
    .poll(() =>
      proResB.evaluate((canvas) => {
        const start = Number(canvas.dataset.frameMediaTime)
        const end = Number(canvas.dataset.frameMediaEndTime)
        const requested = Number(canvas.dataset.frameRequestedMediaTime)
        const seekGeneration = Number(canvas.dataset.frameSeekGeneration)
        const presentedGeneration = Number(canvas.dataset.framePresentedGeneration)
        return (
          canvas.dataset.frameReady === 'true' &&
          Number.isFinite(start) &&
          Number.isFinite(end) &&
          Number.isFinite(requested) &&
          Number.isFinite(seekGeneration) &&
          presentedGeneration === seekGeneration &&
          Boolean(canvas.dataset.frameMediaId) &&
          Boolean(canvas.dataset.frameClipId) &&
          requested >= start
        )
      }),
    )
    .toBe(true)
  await expect(overlay.first()).toBeVisible({ timeout: 10_000 })

  // The current position is eight frames into this short fixture. Keep playback inside it
  // while measuring; slow browser round trips must not let the clip stop at its end.
  await page.locator('[data-timeline-panel]').focus()
  await page.keyboard.press('n')
  await page.getByTitle('Toggle advanced tools').click()
  await expect(page.getByTitle('ループ範囲を解除（Esc）')).toBeVisible()
  await page.getByTitle('Toggle advanced tools').click()
  await page.getByTitle('Go to start (Home)').click()
  await expect(overlay.first()).toBeVisible({ timeout: 10_000 })

  await page.getByTitle('Toggle playback (Space)').click()
  await expect(
    page.getByText('Pause playback to highlight differences on the current frame'),
  ).toBeVisible()
  await expect(overlay).toHaveCount(0)
  await expect(page.getByTitle('Toggle playback (Space)')).toContainText('Pause')
  const countersDuringPlayback = await page.evaluate(() => ({
    ...window.__differenceRegionsTestCounters,
  }))
  await page.waitForTimeout(200)
  await expect(page.getByTitle('Toggle playback (Space)')).toContainText('Pause')
  expect(await page.evaluate(() => window.__differenceRegionsTestCounters)).toEqual(
    countersDuringPlayback,
  )

  await page.getByTitle('Toggle playback (Space)').click()
  await expect(page.getByTitle('Toggle playback (Space)')).toContainText('Play')
  await expect.poll(() => videoA.evaluate((video: HTMLVideoElement) => video.paused)).toBe(true)
  await expect(overlay.first()).toBeVisible({ timeout: 10_000 })
  await expect(page.getByText(/highlighted regions on the current frame/)).toBeVisible()
  await expect(page.getByText('Playback preview')).toHaveCount(0)
  await page.keyboard.press('Escape')

  await page.getByTitle('Go to start (Home)').click()
  await expect(overlay.first()).toBeVisible({ timeout: 10_000 })
  await page.evaluate(() => {
    let callbackId = 1_000_000
    Object.defineProperty(HTMLVideoElement.prototype, 'requestVideoFrameCallback', {
      configurable: true,
      value: () => callbackId++,
    })
  })

  await page.getByRole('tab', { name: 'Side by Side comparison mode' }).click()
  try {
    await expect(overlay).toHaveCount(2, { timeout: 10_000 })
  } catch (error) {
    console.log(
      'Side by Side frame state at overlay timeout',
      JSON.stringify(
        await page.evaluate(() => ({
          sources: Array.from(
            document.querySelectorAll<HTMLVideoElement | HTMLCanvasElement>(
              'video[data-track], canvas[data-track]',
            ),
          ).map((source) => ({
            tag: source.tagName,
            track: source.dataset.track,
            dataset: { ...source.dataset },
            ...(source instanceof HTMLVideoElement
              ? {
                  currentTime: source.currentTime,
                  paused: source.paused,
                  seeking: source.seeking,
                  readyState: source.readyState,
                  videoWidth: source.videoWidth,
                }
              : {
                  width: (source as HTMLCanvasElement).width,
                  height: (source as HTMLCanvasElement).height,
                }),
          })),
          waitingForFrames: document.body.innerText.includes('Waiting for the paused A/B frames'),
        })),
      ),
    )
    throw error
  }
  await expect(videoA).toHaveAttribute('data-frame-ready', 'false')
  await expect(videoA).toHaveAttribute('data-frame-source-media-id', /.+/)
  await expect(videoA).toHaveAttribute('data-frame-source-clip-id', /.+/)
  await expect
    .poll(() =>
      videoA.evaluate((video: HTMLVideoElement) => {
        const generation = video.dataset.frameSeekGeneration
        return (
          video.currentTime === 0 &&
          generation !== undefined &&
          video.dataset.frameInitialFrameGeneration === generation
        )
      }),
    )
    .toBe(true)
  await expect(overlay.nth(0)).toBeVisible()
  await expect(overlay.nth(1)).toBeVisible()

  const geometry = await overlay.evaluateAll((svgs) =>
    svgs.map((svg) => ({
      viewBox: svg.getAttribute('viewBox'),
      rects: Array.from(svg.querySelectorAll('rect')).map((rect) => [
        rect.getAttribute('x'),
        rect.getAttribute('y'),
        rect.getAttribute('width'),
        rect.getAttribute('height'),
      ]),
    })),
  )
  expect(geometry[0]).toEqual(geometry[1])

  await page.setViewportSize({ width: 900, height: 1100 })
  expect(await overlaysStayAlignedWithSources(page)).toBe(true)

  const videoBounds = await videoA.boundingBox()
  expect(videoBounds).not.toBeNull()
  await page.mouse.move(
    videoBounds!.x + videoBounds!.width / 2,
    videoBounds!.y + videoBounds!.height / 2,
  )
  await page.mouse.wheel(0, -100)
  await expect(page.getByText('125%', { exact: true })).toBeVisible()
  expect(await overlaysStayAlignedWithSources(page)).toBe(true)

  const zoomedVideoBounds = await videoA.boundingBox()
  expect(zoomedVideoBounds).not.toBeNull()
  const centerX = zoomedVideoBounds!.x + zoomedVideoBounds!.width / 2
  const centerY = zoomedVideoBounds!.y + zoomedVideoBounds!.height / 2
  await page.mouse.move(centerX, centerY)
  await page.mouse.down()
  await page.mouse.move(centerX + 35, centerY + 20, { steps: 3 })
  await page.mouse.up()
  expect(await overlaysStayAlignedWithSources(page)).toBe(true)
})

async function openMarkedComparison(page: import('@playwright/test').Page, width: number) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  for (const track of ['A', 'B']) {
    const data = await page.evaluate(
      ({ track, width }) => {
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = 2160
        const context = canvas.getContext('2d')!
        context.fillStyle = '#264e8f'
        context.fillRect(0, 0, width, 2160)
        if (track === 'B') {
          context.fillStyle = 'white'
          context.fillRect(1032, 810, 240, 180)
          context.fillRect(2952, 810, 240, 180)
        }
        return canvas.toDataURL().split(',')[1]
      },
      { track, width },
    )
    const chooser = page.waitForEvent('filechooser')
    await page
      .getByText('Media ' + track, { exact: true })
      .last()
      .click()
    await (
      await chooser
    ).setFiles({ name: track + '.png', mimeType: 'image/png', buffer: Buffer.from(data, 'base64') })
  }
}

test('uses DCI 4K source pixels even if Auto rounds the analysis height', async ({ page }) => {
  await openMarkedComparison(page, 4096)
  await page.getByRole('button', { name: 'Zoom to change' }).click()
  await page.getByRole('button', { name: '1:1', exact: true }).click()
  const image = page.locator('img[data-track="a"]').first()
  await expect
    .poll(() =>
      image.evaluate((element) => {
        const rect = element.getBoundingClientRect()
        return Math.min(rect.width, (rect.height * 4096) / 2160)
      }),
    )
    .toBeCloseTo(4096, 1)
})

test('centers each marked change, shows source pixels and restores the manual zoom', async ({
  page,
}) => {
  await openMarkedComparison(page, 3840)
  const maps = page.getByTestId('difference-regions-overlay')
  await expect(maps.first().locator('g')).toHaveCount(2)
  const video = page.locator('img[data-track="a"]').first()
  const rect = maps.first().locator('g')
  const bounds = async (target: import('@playwright/test').Locator) => {
    const box = await target.boundingBox()
    return { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2, width: box!.width }
  }
  for (const mode of ['Slider', 'Side by Side']) {
    await page.getByRole('tab', { name: mode + ' comparison mode' }).click()
    await expect(maps).toHaveCount(mode === 'Slider' ? 1 : 2)
    const before = await bounds(video)
    await page.mouse.move(before.x - 40, before.y)
    if (mode === 'Slider') await page.mouse.wheel(0, -100)
    await expect(page.getByText('125%', { exact: true })).toBeVisible()
    const previous = await bounds(video)
    const initial = await bounds(rect.first())
    await page.mouse.dblclick(initial.x, initial.y)
    const toolbar = page.getByRole('group', { name: 'Difference zoom' })
    await expect(toolbar).toContainText('1/2')
    await expect
      .poll(async () => Math.abs((await bounds(rect.first())).x - before.x))
      .toBeLessThan(2)
    expect((await bounds(rect.first())).width).toBeGreaterThan(initial.width)
    if (mode === 'Slider') {
      // A を全面表示したとき、左の余白に拡大した B の青がはみ出さない。
      await page.evaluate(async () => {
        const { useProjectStore } = await import('/src/stores/projectStore.ts')
        useProjectStore.getState().setSliderPosition(100)
      })
      const edge = await page.screenshot({
        clip: {
          x: Math.round(before.x - before.width / 2) - 20,
          y: Math.round(before.y),
          width: 40,
          height: 2,
        },
      })
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.keyboard.press('Shift+KeyS'),
      ])
      const saved = await readFile(await download.path())
      const readBlue = (file: Buffer, x: number[]) =>
        page.evaluate(
          async ({ png, x }) => {
            const image = await createImageBitmap(
              new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], { type: 'image/png' }),
            )
            const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d')!
            ctx.drawImage(image, 0, 0)
            return x.map((position) => ctx.getImageData(position, image.height / 2, 1, 1).data[2])
          },
          { png: file.toString('base64'), x },
        )
      expect(await readBlue(edge, [5, 35])).toEqual([0, 143])
      // 保存画像は余白が #0d0d0d。中央から少し左は A の背景色。
      expect(await readBlue(saved, [8, 880])).toEqual([13, 143])
    }
    await toolbar.getByRole('button', { name: 'Next change' }).click()
    await expect(toolbar).toContainText('2/2')
    await toolbar.getByRole('button', { name: '1:1' }).click()
    // 1440px の左右比較では片側の幅が 575.5px。リサイズ前後とも 4K の実寸に合わせる。
    for (const width of [1440, 1441, 1440]) {
      await page.setViewportSize({ width, height: 900 })
      await expect.poll(async () => (await bounds(video)).width).toBeCloseTo(3840, 1)
    }
    for (const map of await maps.all()) {
      const centered = await bounds(map.locator('g').nth(1))
      expect(Math.abs(centered.y - before.y)).toBeLessThan(2)
    }
    await toolbar.getByRole('button', { name: 'Restore' }).click()
    await expect.poll(() => bounds(video)).toEqual(previous)
    await toolbar.getByRole('button', { name: 'Zoom to change' }).click()
    await expect(toolbar).toContainText('1/2')
    const point = await bounds(rect.first())
    await page.mouse.dblclick(point.x + 15, point.y)
    await expect.poll(() => bounds(video)).toEqual(previous)
  }

  // 右の 30% の枠と、左の表示範囲外にある 80% の枠が画面上で重なる。
  await page.evaluate(async () => {
    const { useProjectStore } = await import('/src/stores/projectStore.ts')
    useProjectStore.getState().setZoom(2)
  })
  await expect(page.getByText('200%', { exact: true })).toBeVisible()
  const visible = await bounds(maps.last().locator('g').first())
  const clipped = await bounds(rect.last())
  expect(Math.abs(visible.x - clipped.x)).toBeLessThan(6)
  await page.mouse.dblclick(visible.x, visible.y)
  await expect(page.getByRole('group', { name: 'Difference zoom' })).toContainText('1/2', {
    timeout: 1500,
  })
})

// The displayed message must come from real analysis, not a test-supplied runtime object.
test('shows the current-frame result for identical paused sources', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()
  await uploadToTrack(page, 'Media A', 'difference-a.webm')
  await uploadToTrack(page, 'Media B', 'difference-a.webm')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(
    page.getByText('No highlighted differences on the current frame', { exact: true }),
  ).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText('Playback preview')).toHaveCount(0)
})
