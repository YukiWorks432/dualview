import path from 'node:path'

import { expect, test } from '@playwright/test'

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

async function waitForAnalysisProgress(page: import('@playwright/test').Page) {
  // 完了直前の短い進捗表示も、ブラウザーの描画フレームごとに確認する。
  await page.waitForFunction(
    () => {
      const status = document.querySelector('[aria-label="Analysis actions"]')?.textContent ?? ''
      return status.includes('Analyzing') && /Scanned (?:[5-9]|[1-9]\d)%/.test(status)
    },
    undefined,
    { timeout: 30_000 },
  )
}

test('cancels from the overview without counting samples as inspected intervals', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const observer = new MutationObserver(() => {
      const sample = document.querySelector('[data-overview-sample]')
      const actions = document.querySelector('[aria-label="Analysis actions"]')
      const cancel = actions?.querySelector<HTMLButtonElement>('[title="Cancel A/B analysis"]')
      if (!sample || !cancel || !actions?.textContent?.includes('Scanned 0%')) return
      const settings = document.querySelector('[aria-label="Analysis settings"]')
      document.documentElement.dataset.overviewSummary = settings?.textContent ?? ''
      observer.disconnect()
      document.documentElement.dataset.cancelledFromOverview = 'true'
      cancel.click()
    })
    observer.observe(document, { childList: true, subtree: true })
  })
  await page.goto('/')
  const canDecodeAvc = await page.evaluate(
    async () => (await VideoDecoder.isConfigSupported({ codec: 'avc1.64000a' })).supported,
  )
  test.skip(!canDecodeAvc, 'This Chromium build does not support H.264 decoding.')
  await uploadToTrack(page, 'Media A', 'split-early-a.mp4')
  await uploadToTrack(page, 'Media B', 'split-b.mp4')

  const actions = page.getByRole('group', { name: 'Analysis actions' })
  await expect(page.locator('html')).toHaveAttribute('data-cancelled-from-overview', 'true')
  await expect(page.locator('html')).toHaveAttribute(
    'data-overview-summary',
    /Overview: \d+ likely \/ [1-9]\d* sample/,
  )
  await expect(actions).toContainText('Partial results')
  await expect(actions).toContainText('Scanned 0%')
  expect(
    await page.evaluate(async () => {
      const { useTimelineDiffStore } = await import('/src/stores/timelineDiffStore.ts')
      return useTimelineDiffStore.getState().completedFrames
    }),
  ).toBe(0)
  await expect(actions.getByRole('button', { name: 'Resume' })).toHaveCount(0)
  await expect(page.locator('[data-overview-sample]')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Previous highlighted interval' })).toBeInViewport({
    ratio: 1,
  })
  await expect(page.getByRole('button', { name: 'Next highlighted interval' })).toBeDisabled()
})

test('先読みの候補が増えても操作中のマーカーが動かない', async ({ page }) => {
  await page.goto('/')
  await page.waitForFunction(async () => {
    const { usePersistenceStore } = await import('/src/stores/persistenceStore.ts')
    const project = usePersistenceStore.getState()
    return project.currentProjectId && !project.isLoading
  })
  await page.evaluate(async () => {
    const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
    useTimelineStore.getState().addMarker('Review')
  })
  const marker = page.getByRole('button', { name: 'Jump to marker Review' })
  const top = () => marker.evaluate((node) => node.getBoundingClientRect().top)
  for (const width of [1440, 800, 1920]) {
    await page.setViewportSize({ width, height: 900 })
    await page.evaluate(async () => {
      const { useTimelineDiffStore } = await import('/src/stores/timelineDiffStore.ts')
      useTimelineDiffStore.getState().beginAnalysis('check', 'pair')
    })
    await expect(page.getByRole('group', { name: 'Analysis actions' })).toContainText('Scanned 0%')
    await marker.hover()
    const original = await top()
    await page.evaluate(async () => {
      const { useTimelineDiffStore } = await import('/src/stores/timelineDiffStore.ts')
      const store = useTimelineDiffStore.getState()
      for (const index of [0, 30]) {
        store.receiveOverview('check', index, {
          startTime: index / 60,
          endTime: (index + 1) / 60,
          sampleTime: (index + 0.5) / 60,
          status: 'compared',
          differenceRate: index === 0 ? 0 : 0.1,
        })
      }
    })
    await expect(page.getByRole('button', { name: /Overview: 1 likely/ })).toBeEnabled()
    expect(await top()).toBe(original)
    await expect(page.getByRole('button', { name: 'Remove marker Review' })).toBeVisible()
    await expect(page.getByTitle('Add new track', { exact: true })).toBeInViewport({ ratio: 1 })
  }
})

test('inspects the exact overview sample without counting or navigating it as a confirmed change', async ({
  page,
}) => {
  await page.route('**/overview.html', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }),
  )
  await page.goto('/overview.html')
  await page.evaluate(async () => {
    const { mountTimelineDiffProgressFixture, useTimelineDiffStore } =
      await import('/e2e/timelineDiffProgressFixture.tsx')
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
    useTimelineStore.setState({ duration: 10, frameRate: 60 })
    mountTimelineDiffProgressFixture()
    const store = useTimelineDiffStore.getState()
    store.beginAnalysis('overview', 'comparison')
    const swatch = async (color: string) => {
      const canvas = new OffscreenCanvas(16, 9)
      const context = canvas.getContext('2d')!
      context.fillStyle = color
      context.fillRect(0, 0, 16, 9)
      return canvas.convertToBlob()
    }
    const sampleTime = 5 + 1 / 120
    store.receiveOverview(
      'overview',
      300,
      {
        startTime: 5,
        endTime: 5 + 1 / 60,
        sampleTime,
        status: 'compared',
        differenceRate: 0.13,
      },
      {
        colorThreshold: store.colorThreshold,
        entries: [
          {
            sampleTime,
            images: [await swatch('red'), await swatch('blue'), await swatch('white')],
          },
        ],
      },
    )
    store.receiveOverview('overview', 60, {
      startTime: 1,
      endTime: 1 + 1 / 60,
      sampleTime: 1 + 1 / 120,
      status: 'compared',
      differenceRate: 0.01,
    })
    usePlaybackStore.setState({ isPlaying: true })
  })
  const sampleTime = 5 + 1 / 120
  const readPlayback = () =>
    page.evaluate(async () => {
      const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
      const { currentTime, isPlaying } = usePlaybackStore.getState()
      return { currentTime, isPlaying }
    })
  const menu = page.getByRole('button', { name: /Overview: 1 likely \/ 2 samples/ })
  await menu.click()
  const item = page.getByRole('menuitem')
  await expect(item).toHaveCount(1)
  await expect(item.getByRole('img')).toHaveCount(3)
  const previews = await item.locator('img').evaluateAll(async (images: HTMLImageElement[]) => {
    const canvas = new OffscreenCanvas(1, 1)
    const context = canvas.getContext('2d')!
    const colors = []
    for (const image of images) {
      await image.decode()
      context.drawImage(image, 0, 0, 1, 1)
      colors.push([image.alt, ...context.getImageData(0, 0, 1, 1).data])
    }
    return colors
  })
  expect(previews).toEqual([
    ['A', 255, 0, 0, 255],
    ['B', 0, 0, 255, 255],
    ['Difference mask', 255, 255, 255, 255],
  ])
  expect((await readPlayback()).isPlaying).toBe(true)
  // 選択中に手前の候補が届いても、表示中の件数と行はそろったままにする。
  await page.evaluate(async () => {
    const { useTimelineDiffStore } = await import('/src/stores/timelineDiffStore.ts')
    useTimelineDiffStore.getState().receiveOverview('overview', 240, {
      startTime: 4,
      endTime: 4 + 1 / 60,
      sampleTime: 4 + 1 / 120,
      status: 'compared',
      differenceRate: 0.2,
    })
  })
  await expect(page.locator('[data-overview-likely="true"]')).toHaveCount(2)
  await expect(menu).toBeVisible()
  await expect(item).toContainText('13.00%')
  await item.press('Enter')
  await expect(page.getByRole('button', { name: /Overview: 2 likely \/ 3 samples/ })).toBeVisible()
  expect(await readPlayback()).toEqual({ currentTime: sampleTime, isPlaying: false })
  await expect(page.getByRole('button', { name: 'Next highlighted interval' })).toBeDisabled()
  await expect(page.getByRole('group', { name: 'Analysis actions' })).toContainText('Scanned 0%')
  await expect(page.getByRole('group', { name: 'Analysis settings' })).toContainText('0 found')

  // Pixel の変更でマスクが無効になっても時刻と面積で選べる。
  await page.evaluate(async () => {
    const { useTimelineDiffStore } = await import('/src/stores/timelineDiffStore.ts')
    useTimelineDiffStore.getState().setColorThreshold(0.24)
  })
  await page.getByRole('button', { name: /Overview: 2 likely/ }).click()
  await expect(item).toHaveCount(2)
  await expect(item.last()).toContainText('13.00%')
  await expect(item.last().getByRole('img')).toHaveCount(0)
  await item.first().click()
  expect(await readPlayback()).toEqual({ currentTime: 4 + 1 / 120, isPlaying: false })

  await page.evaluate(async () => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    usePlaybackStore.getState().seek(0)
  })
  const lane = page.getByRole('img', { name: /Read-only A\/B difference lane/ })
  // 1 px ずれて押しても、観測した時刻へ移動する。
  await lane.click({ position: { x: sampleTime * 160 + 1, y: 3 } })
  expect(await readPlayback()).toEqual({ currentTime: sampleTime, isPlaying: false })
  await page.evaluate(async () => {
    const { useTimelineDiffStore } = await import('/src/stores/timelineDiffStore.ts')
    const store = useTimelineDiffStore.getState()
    store.receiveFrames('overview', { startIndex: 240, frames: [store.overview[240]] }, 600)
    store.receiveFrames('overview', { startIndex: 300, frames: [store.overview[300]] }, 600)
  })
  await expect(page.getByRole('button', { name: /Overview: 0 likely \/ 1 sample/ })).toBeDisabled()
  await expect(page.getByRole('group', { name: 'Analysis actions' })).toContainText('Scanned <1%')
  await expect(page.getByRole('button', { name: 'Next highlighted interval' })).toBeEnabled()
})

async function sampleFrameDifferenceRates(
  lane: import('@playwright/test').Locator,
  duration: number,
  frameCount: number,
) {
  const laneWidth = await lane.evaluate((canvas) =>
    Number.parseFloat(canvas.parentElement?.style.width ?? '0'),
  )
  const titles: string[] = []
  for (let index = 0; index < frameCount; index++) {
    await lane.evaluate(
      (canvas, { index, frameCount, laneWidth }) => {
        const rect = canvas.getBoundingClientRect()
        const clientX = rect.left + (index + 0.5) * (laneWidth / frameCount)
        canvas.dispatchEvent(
          new PointerEvent('pointermove', { bubbles: true, clientX, clientY: rect.top + 16 }),
        )
      },
      { index, frameCount, laneWidth },
    )
    // Wait for the requested interval, not just a generic or previous frame's title.
    const sampleTime = ((index + 0.5) * duration) / frameCount
    await expect
      .poll(async () => {
        const title = await lane.getAttribute('title')
        const interval = /^(?<start>[\d.]+)–(?<end>[\d.]+)s.*Frame difference: <?[\d.]+%/.exec(
          title ?? '',
        )
        return (
          interval !== null &&
          Number(interval.groups!.start) <= sampleTime &&
          sampleTime < Number(interval.groups!.end)
        )
      })
      .toBe(true)
    titles.push((await lane.getAttribute('title'))!)
  }
  expect(titles).toHaveLength(frameCount)
  expect(new Set(titles).size).toBe(frameCount)
  return titles.map((title) => {
    const match = /Frame difference: <?([\d.]+)%/.exec(title)
    expect(match, title).not.toBeNull()
    return Number(match?.[1] ?? 0)
  })
}

async function openUhdAvcPair(page: import('@playwright/test').Page) {
  await page.goto('/')
  const avc = await page.evaluate(
    async () => (await VideoDecoder.isConfigSupported({ codec: 'avc1.64000a' })).supported,
  )
  test.skip(!avc, 'This Chromium build does not support H.264 decoding.')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()
  await uploadToTrack(page, 'Media A', 'scale-uhd.mp4')
  await uploadToTrack(page, 'Media B', 'scale-uhd.mp4')
  const actions = page.getByRole('group', { name: 'Analysis actions' })
  await expect(actions).toContainText('Complete')
  return actions
}

for (const [mode, start, release] of [
  ['slider', 'before seek', 'seeked'],
  ['slider', 'before seek', 'deadline'],
  ['split', 'before seek', 'seeked'],
  ['quad', 'before seek', 'deadline'],
  ['slider', 'during seek', 'deadline'],
  ['split', 'during seek without a start event', 'seeked'],
] as const) {
  test(`keeps 4K AVC preview priority in ${mode} when started ${start} until ${release}`, async ({
    page,
  }) => {
    await page.clock.install()
    const actions = await openUhdAvcPair(page)
    await page.evaluate(async (mode) => {
      const { useProjectStore } = await import('/src/stores/projectStore.ts')
      useProjectStore.getState().setComparisonMode(mode)
    }, mode)
    const previews = page.locator('video[data-frame-source-media-id]')
    await expect(previews).toHaveCount(2)
    await expect
      .poll(() =>
        previews.evaluateAll((videos) =>
          videos.every(
            (video) => video instanceof HTMLVideoElement && video.readyState >= 2 && !video.seeking,
          ),
        ),
      )
      .toBe(true)
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 60_000)))
    await page.evaluate(async (start) => {
      const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
      const { startTimelineDiffAnalysis } = await import('/src/hooks/useTimelineDiff.ts')
      useTimelineStore.getState().setDuration(60)
      if (start === 'before seek') startTimelineDiffAnalysis()
      // 両方の動画がシーク中なら、位置を再指定しても新しい seeking は届かない。
      for (const video of document.querySelectorAll('video[data-frame-source-media-id]')) {
        Object.defineProperty(video, 'seeking', { configurable: true, value: true })
        if (start !== 'during seek without a start event') video.dispatchEvent(new Event('seeking'))
      }
    }, start)
    if (start !== 'before seek') {
      await page.clock.fastForward(600)
      await page.evaluate(async () => {
        const { startTimelineDiffAnalysis } = await import('/src/hooks/useTimelineDiff.ts')
        startTimelineDiffAnalysis()
      })
      expect(await actions.textContent()).toContain('Preview priority')
    }
    await page.clock.fastForward(start === 'before seek' ? 2400 : 1800)
    await page.evaluate(async () => {
      const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
      usePlaybackStore.getState().seek(0)
    })
    await page.clock.fastForward(600)
    expect(await actions.textContent()).toContain('Preview priority')

    if (release === 'seeked') {
      for (const index of [0, 1]) {
        await previews.nth(index).evaluate((video) => {
          Reflect.deleteProperty(video, 'seeking')
          video.dispatchEvent(new Event('seeked'))
        })
        if (index === 0) expect(await actions.textContent()).toContain('Preview priority')
      }
    } else {
      await page.clock.fastForward(600)
    }
    await expect(actions).toContainText('Complete')
    if (release === 'deadline' && start === 'during seek') {
      // 完了通知が来ないまま再解析しても、同じシークのために再度待たない。
      await page.evaluate(async () => {
        const { startTimelineDiffAnalysis } = await import('/src/hooks/useTimelineDiff.ts')
        startTimelineDiffAnalysis()
      })
      await expect(actions).toContainText('Complete')
    }
  })
}

test('continues a 4K AVC comparison automatically after playback takes priority', async ({
  page,
}) => {
  const actions = await openUhdAvcPair(page)

  // 4K 素材は同じ3フレーム。末尾を空白にして、長尺タイムラインでの再生を確かめる。
  await page.evaluate(async () => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
    const { startTimelineDiffAnalysis } = await import('/src/hooks/useTimelineDiff.ts')
    useTimelineStore.getState().setDuration(60)
    usePlaybackStore.getState().play()
    startTimelineDiffAnalysis()
  })
  await expect(actions).toContainText('Preview priority · Scan resumes after playback')
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll<HTMLVideoElement>('video[data-track]')).some(
      (video) => video.currentTime > 0.25,
    ),
  )
  await page.getByRole('button', { name: 'Pause', exact: true }).first().click()
  await expect(actions).toContainText('Complete')
  const scores = await page.evaluate(async () => {
    const { useTimelineDiffStore } = await import('/src/stores/timelineDiffStore.ts')
    return useTimelineDiffStore
      .getState()
      .frames.filter((f) => f.status === 'compared')
      .map((f) => f.differenceRate)
  })
  expect(scores).toEqual([0, 0, 0])
})

test('ProRes analysis preserves every interval when playback priority ends', async ({ page }) => {
  await page.route('**/prores.html', (route) =>
    route.fulfill({
      contentType: 'text/html',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      body: '<input type="file">',
    }),
  )
  await page.goto('/prores.html')
  await page
    .locator('input')
    .setInputFiles(path.join(process.cwd(), 'e2e', 'fixtures', 'playback-colors.mov'))
  const result = await page.evaluate(async () => {
    const file = document.querySelector('input')!.files![0]
    const sources = ['a', 'b'].map((id) => ({ id, file, type: 'video', hasAlpha: false }))
    const [a, b] = sources.map(({ id }, i) => ({
      id,
      mediaId: id,
      trackId: id,
      startTime: 0,
      endTime: 3,
      inPoint: i,
      outPoint: i + 3,
    }))
    const worker = new Worker('/src/lib/media/timelineDiff.worker.ts', { type: 'module' })
    const jobId = 'prores'
    const rates: number[] = []
    let duringPlayback = 0
    try {
      return await new Promise<{ rates: number[]; duringPlayback: number }>((resolve, reject) => {
        worker.onerror = (e) => reject(new Error(e.message))
        worker.onmessage = ({ data }) => {
          if (data.type === 'progress') {
            for (const [offset, frame] of data.range.frames.entries()) {
              const index = data.range.startIndex + offset
              if (rates[index] !== undefined) {
                reject(new Error('Repeated comparison at interval ' + index))
                return
              }
              rates[index] = frame.differenceRate
            }
            if (!duringPlayback) {
              duringPlayback = rates.length
              worker.postMessage({ type: 'previewActivity', jobId, playing: false })
            }
          }
          if (data.type === 'finished') {
            if (data.status !== 'complete') reject(new Error(data.message))
            else resolve({ rates, duringPlayback })
          }
        }
        worker.postMessage({
          type: 'analyze',
          jobId,
          input: {
            sources,
            clipsA: [a],
            clipsB: [b],
            duration: 3,
            parallel: false,
            resolution: 'standard',
            colorThreshold: 0.1,
          },
        })
        worker.postMessage({ type: 'previewActivity', jobId, playing: true })
      })
    } finally {
      worker.terminate()
    }
  })
  // Red changes to blue at 2 s. B starts one second ahead of A.
  expect(result.duringPlayback).toBeGreaterThan(0)
  expect(result.duringPlayback).toBeLessThan(30)
  expect(result.rates).toEqual([...Array(10).fill(0), ...Array(10).fill(1), ...Array(10).fill(0)])
})

test('compares uploaded A/B video frames without moving the shared playhead during analysis', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')

  await expect(page.getByRole('img', { name: /Read-only A\/B difference lane/ })).toBeVisible()
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()

  await uploadToTrack(page, 'Media A', 'difference-a.webm')
  await expect(page.getByText('Not analyzed', { exact: true }).first()).toBeVisible()

  const playheadTime = page.getByTestId('timeline-current-time')
  await expect(playheadTime).toBeVisible()
  await page.evaluate(() => {
    const timeDisplay = document.querySelector('[data-testid="timeline-current-time"]')
    if (!timeDisplay) throw new Error('Timeline time display was not found')
    ;(window as Window & { timelineTimeSamples?: string[] }).timelineTimeSamples = [
      timeDisplay.textContent ?? '',
    ]
    new MutationObserver(() => {
      ;(window as Window & { timelineTimeSamples?: string[] }).timelineTimeSamples?.push(
        timeDisplay.textContent ?? '',
      )
    }).observe(timeDisplay, { childList: true, subtree: true, characterData: true })
  })
  await uploadToTrack(page, 'Media B', 'difference-b.mov')
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible({ timeout: 60_000 })
  await expect(page.getByRole('button', { name: 'Next highlighted interval' })).toBeEnabled()
  const sampledTimes = await page.evaluate(
    () => (window as Window & { timelineTimeSamples?: string[] }).timelineTimeSamples ?? [],
  )
  expect(new Set(sampledTimes).size).toBe(1)
})

for (const mode of ['initial playhead', 'seek', 'loop'] as const) {
  test(`prioritizes the ${mode} and completes the same comparison`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/')
    const avc = await page.evaluate(
      async () => (await VideoDecoder.isConfigSupported({ codec: 'avc1.64000a' })).supported,
    )
    test.skip(!avc, 'This Chromium build does not support H.264 decoding.')
    test.skip(process.env.VITE_PARALLEL_TIMELINE_DIFF === '0', 'Parallel analysis is disabled.')
    await page.getByRole('button', { name: 'Hide filmstrip' }).click()
    await uploadToTrack(page, 'Media A', 'partition-a.mp4')
    await uploadToTrack(page, 'Media B', 'partition-b.mp4')
    const complete = page.getByText('Complete', { exact: true }).first()
    await expect(complete).toBeVisible()
    const knownScores = () =>
      page.evaluate(async () => {
        const { useTimelineDiffStore } = await import('/src/stores/timelineDiffStore.ts')
        return useTimelineDiffStore.getState().frames
      })
    const expected = await knownScores()
    expect(expected).toHaveLength(300)

    await page.evaluate(async (mode) => {
      const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
      const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
      const { useTimelineDiffStore } = await import('/src/stores/timelineDiffStore.ts')
      const targetTime = mode === 'loop' ? 20 : 25
      if (mode === 'initial playhead') usePlaybackStore.getState().seek(targetTime)

      const order: number[] = []
      Reflect.set(window, '__analysisPriorityOrder', order)
      const unsubscribe = useTimelineDiffStore.subscribe((state) => {
        for (const time of [10, 15, targetTime]) {
          if (!order.includes(time) && state.frameTable[time * 10]?.status === 'compared') {
            order.push(time)
          }
        }
        if (state.status === 'complete') unsubscribe()
      })

      window.Worker = class extends Worker {
        constructor(url: string | URL, options?: WorkerOptions) {
          if (!String(url).includes('timelineDiff.worker')) {
            super(url, options)
            return
          }
          const moduleUrl = new URL(url, location.href).href
          // Give the small fixture a measurable prefix, keeping the real child and comparisons.
          const script = `
            Object.defineProperties(navigator, {
              hardwareConcurrency: { value: 8 }, deviceMemory: { value: 8 },
            })
            self.Worker = class extends Worker {
              constructor(_url, options) { super(${JSON.stringify(moduleUrl)}, options) }
            }
            const read = OffscreenCanvasRenderingContext2D.prototype.getImageData
            OffscreenCanvasRenderingContext2D.prototype.getImageData = function (...args) {
              const deadline = performance.now() + 12 * (args[3] / 64)
              while (performance.now() < deadline) {}
              return read.apply(this, args)
            }
            import ${JSON.stringify(moduleUrl)}
          `
          super(URL.createObjectURL(new Blob([script], { type: 'text/javascript' })), options)
          if (mode === 'initial playhead') return
          const prioritize = ({ data }: MessageEvent) => {
            if (data.type !== 'progress') return
            this.removeEventListener('message', prioritize)
            if (mode === 'seek') usePlaybackStore.getState().seek(targetTime)
            else useTimelineStore.setState({ loopRegion: { inPoint: targetTime, outPoint: 22 } })
          }
          this.addEventListener('message', prioritize)
        }
      }
    }, mode)

    await page.getByRole('button', { name: 'Analyze', exact: true }).click()
    await expect(complete).toBeVisible({ timeout: 30_000 })
    const { order, time } = await page.evaluate(async () => {
      const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
      return {
        order: Reflect.get(window, '__analysisPriorityOrder'),
        time: usePlaybackStore.getState().currentTime,
      }
    })
    // After the prioritized interval, the idle worker covers the center while the prefix runs.
    expect(order).toEqual([mode === 'loop' ? 20 : 25, 15, 10])
    expect(time).toBe(mode === 'loop' ? 0 : 25)
    expect(await knownScores()).toEqual(expected)
  })
}

test('restarts automatic analysis after a comparison track is emptied and restored', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()

  await uploadToTrack(page, 'Media A', 'long-quality-high.webm')
  await page.getByRole('button', { name: 'Analysis resolution', exact: true }).click()
  await page.getByRole('menuitemradio', { name: 'Full', exact: true }).click()
  await uploadToTrack(page, 'Media B', 'long-quality-low.webm')

  await expect(page.getByRole('button', { name: 'Cancel' })).toBeVisible()
  await waitForAnalysisProgress(page)

  await page.locator('[data-clip]').nth(1).click()
  await page.keyboard.press('Delete')
  await expect(page.locator('[data-clip]')).toHaveCount(1)

  const mediaCard = page.locator('[draggable="true"]').filter({ hasText: 'long-quality-low.webm' })
  await mediaCard.getByTitle('Add to Track B').click()
  await expect(page.locator('[data-clip]')).toHaveCount(2)
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible({
    timeout: 60_000,
  })
})

test('restarts manual analysis after a comparison track is emptied and restored', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()

  await uploadToTrack(page, 'Media A', 'long-quality-high.webm')
  await page.getByRole('button', { name: 'Analysis resolution', exact: true }).click()
  await page.getByRole('menuitemradio', { name: 'Full', exact: true }).click()
  await uploadToTrack(page, 'Media B', 'long-quality-low.webm')
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible({
    timeout: 60_000,
  })

  await page.getByRole('button', { name: 'Analyze', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Cancel' })).toBeVisible()
  await waitForAnalysisProgress(page)

  await page.locator('[data-clip]').nth(1).click()
  await page.keyboard.press('Delete')
  await expect(page.locator('[data-clip]')).toHaveCount(1)

  const mediaCard = page.locator('[draggable="true"]').filter({
    hasText: 'long-quality-low.webm',
  })
  await mediaCard.getByTitle('Add to Track B').click()
  await expect(page.locator('[data-clip]')).toHaveCount(2)
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible({
    timeout: 60_000,
  })
})

test('keeps a one-frame change and exposes its exact interval on hover', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()

  await uploadToTrack(page, 'Media A', 'difference-a.webm')
  await uploadToTrack(page, 'Media B', 'difference-brief.webm')
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible({ timeout: 60_000 })
  await expect(page.getByRole('button', { name: 'Next highlighted interval' })).toBeEnabled()

  const lane = page.getByRole('img', { name: /Read-only A\/B difference lane/ })
  const laneWidth = await lane.evaluate((canvas) =>
    Number.parseFloat(canvas.parentElement?.style.width ?? '0'),
  )
  await lane.hover({ position: { x: (0.375 / 0.75) * laneWidth, y: 16 } })
  await expect(lane).toHaveAttribute('title', /0\.250–0\.500s.*100\.00%/)
})

test('keeps the cached A/B and mask visible until both selected frames are ready', async ({
  page,
}) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()
  await uploadToTrack(page, 'Media A', 'difference-a.webm')
  await uploadToTrack(page, 'Media B', 'difference-brief.webm')
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible({ timeout: 60_000 })
  await page.getByRole('button', { name: 'Open difference review' }).click()
  const row = page.getByRole('option', { name: /00:00.25/ })
  const preview = page.getByRole('status', { name: 'Cached difference preview' })
  const video = page.locator('video[data-track="b"]').first()
  // B のシークだけを保留し、A が表示されても縮小画像が残ることを確かめる。
  await video.evaluate((element) =>
    Object.defineProperty(element, 'seeking', { configurable: true, value: true }),
  )
  await row.click()
  await expect(preview).toContainText('Preview')
  await expect
    .poll(() =>
      preview.locator('img').evaluateAll((images: HTMLImageElement[]) =>
        images.map((image) => {
          if (!image.complete || !image.naturalWidth) return null
          const ctx = new OffscreenCanvas(1, 1).getContext('2d')!
          ctx.drawImage(image, 0, 0, 1, 1)
          return ctx.getImageData(0, 0, 1, 1).data[0] > 220 ? 'white' : 'black'
        }),
      ),
    )
    .toEqual(['black', 'white', 'white'])
  await expect(page.locator('video[data-track="a"]').first()).toHaveJSProperty('currentTime', 0.375)
  await expect(preview).toBeVisible()
  await video.evaluate((element) => {
    Reflect.deleteProperty(element, 'seeking')
    element.dispatchEvent(new Event('seeked'))
  })
  await expect(preview).toBeHidden({ timeout: 2000 })
  await expect(video).toHaveJSProperty('currentTime', 0.375)
  await video.evaluate((element) =>
    Object.defineProperty(element, 'seeking', { configurable: true, value: true }),
  )
  // 先読みした時刻を選んだ後に、確定区間のピークが別の時刻に移る。
  await prepareOverview(page)
  await page.getByRole('option', { name: /Candidate/ }).click()
  await expect(preview).toBeVisible()
  await moveOverviewPeak(page)
  await expect(page.getByRole('option', { name: /00:00.00/ })).toBeVisible()
  await expect(preview).toContainText('00:00.37', { timeout: 1000 })
  const list = page.getByRole('listbox')
  await list.press('Space')
  await expect(page.getByRole('button', { name: /Stop loop/ })).toBeVisible()
  await expect(preview).toBeHidden()
  await list.press('Space')
  expect(
    await page.evaluate(async () => {
      const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
      return usePlaybackStore.getState().currentTime
    }),
  ).toBe(0.375)
})

async function prepareOverview(page: import('@playwright/test').Page) {
  await page.evaluate(async () => {
    const { useTimelineDiffStore } = await import('/src/stores/timelineDiffStore.ts')
    const store = useTimelineDiffStore.getState()
    const thumbnail = store.thumbnails.get(0.375)!
    store.beginAnalysis('scan', 'candidate')
    store.receiveOverview('scan', 1, store.frames[1], {
      colorThreshold: store.colorThreshold,
      entries: [thumbnail],
    })
    store.receiveOverview('scan', 2, store.frames[2])
  })
}

async function moveOverviewPeak(page: import('@playwright/test').Page) {
  await page.evaluate(async () => {
    const { useTimelineDiffStore } = await import('/src/stores/timelineDiffStore.ts')
    useTimelineDiffStore.getState().receiveFrames(
      'scan',
      {
        startIndex: 0,
        frames: [
          { startTime: 0, endTime: 0.25, sampleTime: 0.125, differenceRate: 1, status: 'compared' },
          {
            startTime: 0.25,
            endTime: 0.5,
            sampleTime: 0.375,
            differenceRate: 0.5,
            status: 'compared',
          },
        ],
      },
      3,
    )
  })
}

test('previews the image still shown in Overview if the peak moves before the click', async ({
  page,
}) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()
  await uploadToTrack(page, 'Media A', 'difference-a.webm')
  await uploadToTrack(page, 'Media B', 'difference-brief.webm')
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible({ timeout: 60_000 })
  await prepareOverview(page)
  await page
    .locator('video[data-track="b"]')
    .first()
    .evaluate((element) =>
      Object.defineProperty(element, 'seeking', { configurable: true, value: true }),
    )
  await page.getByRole('button', { name: /Overview: 1 likely/ }).click()
  const item = page.getByRole('menuitem', { name: /00:00.37/ })
  await expect(item.getByRole('img')).toHaveCount(3)
  await moveOverviewPeak(page)
  await item.click()
  const preview = page.getByRole('status', { name: 'Cached difference preview' })
  await expect(preview).toContainText('00:00.37', { timeout: 1500 })
  await expect(preview.locator('img')).toHaveCount(3)
})

test('keeps the preview during a Split Screen seek and dismisses it on navigation', async ({
  page,
}) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()
  await uploadToTrack(page, 'Media A', 'difference-a.webm')
  await uploadToTrack(page, 'Media B', 'difference-brief.webm')
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible({ timeout: 60_000 })
  await page.evaluate(async () => {
    const { useProjectStore } = await import('/src/stores/projectStore.ts')
    useProjectStore.getState().setComparisonMode('split')
  })
  await page.getByRole('button', { name: 'Open difference review' }).click()
  await page
    .locator('video[data-frame-source-media-id]')
    .nth(1)
    .evaluate((element) =>
      Object.defineProperty(element, 'seeking', { configurable: true, value: true }),
    )
  await page.getByRole('option', { name: /00:00.25/ }).click()
  const preview = page.getByRole('status', { name: 'Cached difference preview' })
  await expect(preview).toContainText('00:00.37', { timeout: 1500 })
  await page.getByTitle('Go to start (Home)').click()
  await expect(preview).toBeHidden({ timeout: 1500 })

  // 分割した素材の後半へ移ると、先頭クリップではなく選択位置の映像が表示される。
  const rightId = await page.evaluate(async () => {
    const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    const state = useTimelineStore.getState()
    const left = state.tracks.find((track) => track.type === 'a')!.clips[0]
    const right = state.splitClip(left.id, 0.25)!
    usePlaybackStore.getState().seek(0.375, { exact: true })
    return right.id
  })
  const a = page.locator('video[data-track="a"]').first()
  await expect(a).toHaveAttribute('data-frame-source-clip-id', rightId)
  await expect(a).toHaveJSProperty('currentTime', 0.375)
})

test('shows peak thumbnails before analysis completes, seeks and clears them on replacement', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.addInitScript(() => {
    // Keep the tiny fixture's real progress and delay its completion notification until inspected.
    window.Worker = class extends Worker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        if (!String(url).includes('timelineDiff.worker')) return
        this.addEventListener('message', (event) => {
          if (event.data.type !== 'finished' || !event.isTrusted) return
          event.stopImmediatePropagation()
          window.addEventListener(
            'release-analysis-finish',
            () => {
              this.dispatchEvent(new MessageEvent('message', { data: event.data }))
            },
            { once: true },
          )
        })
      }
    }
  })
  await page.goto('/')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()
  await uploadToTrack(page, 'Media A', 'difference-a.webm')
  await uploadToTrack(page, 'Media B', 'difference-brief.webm')
  await page.setViewportSize({ width: 320, height: 640 })

  const trigger = page.getByRole('button', { name: 'Difference list' })
  await expect(trigger).toBeInViewport({ ratio: 1 })
  await trigger.press('Enter')
  const panel = page.getByRole('dialog', { name: 'Difference list' })
  await expect(panel.getByRole('status')).toHaveText(
    /Analysis in progress · Scanned \d+% · 1 highlighted interval/,
  )
  const row = panel.getByRole('button', { name: /Start 0.250 s Duration 0.250 s Peak 100.0%/ })
  await expect(row).toBeVisible()
  const tones = async () =>
    row.getByRole('img').evaluateAll((elements) =>
      elements.map((element) => {
        const image = element as HTMLImageElement
        if (!image.complete || !image.naturalWidth) return null
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = 1
        const context = canvas.getContext('2d')!
        context.drawImage(image, 0, 0, 1, 1)
        return context.getImageData(0, 0, 1, 1).data[0] > 220 ? 'white' : 'black'
      }),
    )
  // The three-frame fixture changes only B’s middle frame from black to white.
  await expect.poll(tones).toEqual(['black', 'white', 'white'])
  await page.evaluate(() => window.dispatchEvent(new Event('release-analysis-finish')))
  await expect(panel.getByRole('status')).toHaveText('Analysis complete · 1 highlighted interval')
  await row.press('Enter')
  await expect(panel).toBeHidden()

  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
        return usePlaybackStore.getState().currentTime
      }),
    )
    .toBeCloseTo(0.375, 6)
  await expect
    .poll(() =>
      page.locator('video[data-track]').evaluateAll((elements) =>
        elements
          .map((element) => {
            const video = element as HTMLVideoElement
            if (video.seeking || video.readyState < 2 || Math.abs(video.currentTime - 0.375) > 1e-5)
              return null
            const canvas = document.createElement('canvas')
            canvas.width = canvas.height = 1
            const context = canvas.getContext('2d')!
            context.drawImage(video, 0, 0, 1, 1)
            return [
              video.dataset.track,
              context.getImageData(0, 0, 1, 1).data[0] > 220 ? 'white' : 'black',
            ]
          })
          .sort(),
      ),
    )
    .toEqual([
      ['a', 'black'],
      ['b', 'white'],
    ])

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.evaluate(() => {
    const requests = new Set<string>()
    Reflect.set(window, 'thumbnailRequests', requests)
    const postMessage = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (message, options) {
      if (message.type === 'thumbnails') {
        requests.add(JSON.stringify([message.input.colorThreshold, message.sampleTimes]))
      }
      if (message.type === 'analyze') requests.add('full analysis')
      postMessage.call(this, message, Array.isArray(options) ? { transfer: options } : options)
    }
  })
  const pixelThreshold = page.getByRole('slider', { name: 'Pixel difference threshold' })
  for (const key of ['ArrowRight', 'ArrowLeft']) {
    await pixelThreshold.press(key)
    await trigger.click()
    await expect.poll(tones).toEqual(['black', 'white', 'white'])
    await page.keyboard.press('Escape')
  }
  expect(await page.evaluate(() => [...Reflect.get(window, 'thumbnailRequests')])).toEqual([
    '[0.11,[0.375]]',
    '[0.1,[0.375]]',
  ])
  await page.locator('[data-clip]').nth(1).click({ button: 'right' })
  await page.getByText('Replace Media', { exact: true }).hover()
  await page.getByRole('button', { name: 'difference-a.webm', exact: true }).click()
  await trigger.click()
  await expect(panel.getByRole('status')).toContainText('Outdated results')
  await expect(panel.getByRole('img')).toHaveCount(0)
})

test('calibrates compression-only differences on the default thresholds', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()

  await uploadToTrack(page, 'Media A', 'quality-high.webm')
  await uploadToTrack(page, 'Media B', 'quality-low.webm')
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible({ timeout: 60_000 })

  await page.getByRole('button', { name: 'Difference list' }).click()
  await expect(
    page.getByRole('dialog').getByText('No highlighted intervals at the current thresholds.'),
  ).toBeVisible()
  await page.keyboard.press('Escape')
  // Give every source frame several CSS pixels so mouse coordinates cannot alias neighbors.
  await page.locator('[data-timeline-panel]').focus()
  for (let step = 0; step < 10; step++) await page.keyboard.press('Equal')
  const lane = page.getByRole('img', { name: /Read-only A\/B difference lane/ })
  await expect
    .poll(() =>
      lane.evaluate((canvas) => Number.parseFloat(canvas.parentElement?.style.width ?? '0')),
    )
    .toBeGreaterThan(450)
  const duration = await page
    .locator('video[data-track="a"]')
    .first()
    .evaluate((video: HTMLVideoElement) => video.duration)
  const frameCount = 45
  const measuredRates = await sampleFrameDifferenceRates(lane, duration, frameCount)
  const peakRate = Math.max(...measuredRates)
  console.log(
    `Compression calibration peak across ${frameCount} source frames: ${peakRate.toFixed(2)}%`,
  )
  expect(peakRate).toBeLessThan(2)
  await expect(page.getByRole('button', { name: 'Next highlighted interval' })).toBeDisabled()
})

test('applies area and pixel thresholds immediately and agrees with a fresh analysis', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const counters = { analysisRequests: 0 }
    Object.defineProperty(window, '__timelineAnalysisCounters', { value: counters })
    const workers = new WeakSet<Worker>()
    window.Worker = new Proxy(window.Worker, {
      construct(target, args, newTarget) {
        const worker = Reflect.construct(target, args, newTarget) as Worker
        if (String(args[0]).includes('timelineDiff.worker')) workers.add(worker)
        return worker
      },
    })
    const original = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (message, ...transfer) {
      if (workers.has(this) && message?.type === 'analyze') counters.analysisRequests++
      return Reflect.apply(original, this, [message, ...transfer])
    }
  })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()

  await uploadToTrack(page, 'Media A', 'pattern-quality-high.webm')
  await uploadToTrack(page, 'Media B', 'pattern-quality-low.webm')
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible({ timeout: 60_000 })

  const lane = page.getByRole('img', { name: /Read-only A\/B difference lane/ })
  const duration = await page
    .locator('video[data-track="a"]')
    .first()
    .evaluate((video: HTMLVideoElement) => video.duration)
  const measuredRates = await sampleFrameDifferenceRates(lane, duration, 12)
  const peakRate = Math.max(...measuredRates)
  console.log(`Generated-pattern compression calibration peak: ${peakRate.toFixed(2)}%`)
  expect(peakRate).toBeGreaterThan(2)
  const nextInterval = page.getByRole('button', { name: 'Next highlighted interval' })
  await expect(nextInterval).toBeEnabled()

  const requestsBefore = await page.evaluate(
    () =>
      (window as Window & { __timelineAnalysisCounters?: { analysisRequests: number } })
        .__timelineAnalysisCounters!.analysisRequests,
  )
  expect(requestsBefore).toBeGreaterThan(0)
  const areaThreshold = page.getByRole('slider', { name: 'Highlight area threshold' })
  await areaThreshold.focus()
  for (let step = 0; step < 6; step++) await areaThreshold.press('ArrowRight')
  await expect(areaThreshold).toHaveValue('0.05')
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible()
  await expect(nextInterval).toBeDisabled()
  // Wait beyond the automatic-analysis debounce; a restart must not hide behind Complete.
  await page.waitForTimeout(500)
  expect(
    await page.evaluate(
      () =>
        (window as Window & { __timelineAnalysisCounters?: { analysisRequests: number } })
          .__timelineAnalysisCounters!.analysisRequests,
    ),
  ).toBe(requestsBefore)

  await areaThreshold.focus()
  for (let step = 0; step < 6; step++) await areaThreshold.press('ArrowLeft')
  await expect(nextInterval).toBeEnabled()
  const getScores = () =>
    page.evaluate(async () => {
      const { useTimelineDiffStore } = await import('/src/stores/timelineDiffStore.ts')
      const { frames, segments, startedAt } = useTimelineDiffStore.getState()
      return { rates: frames.map((frame) => frame.differenceRate), segments, startedAt }
    })
  const original = await getScores()
  const pixel = page.getByRole('slider', { name: 'Pixel difference threshold' })
  await pixel.focus()
  for (let step = 0; step < 20; step++) await pixel.press('ArrowRight')
  await expect(pixel).toHaveValue('0.3')
  await expect(nextInterval).toBeDisabled()
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible()

  const updated = await getScores()
  expect(updated.rates).toHaveLength(original.rates.length)
  expect(updated.rates.some((rate, index) => (rate ?? 0) < (original.rates[index] ?? 0))).toBe(true)
  expect(updated.startedAt).toBe(original.startedAt)
  expect(updated.segments).toEqual([])
  expect(
    await page.evaluate(() => Reflect.get(window, '__timelineAnalysisCounters').analysisRequests),
  ).toBe(requestsBefore)

  await page.getByRole('button', { name: 'Analyze', exact: true }).click()
  await expect.poll(async () => (await getScores()).startedAt).toBeGreaterThan(updated.startedAt)
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible()
  const fresh = await getScores()
  expect(fresh.rates).toEqual(updated.rates)
  expect(fresh.segments).toEqual(updated.segments)

  const comparisons = await page.evaluate(async () => {
    const [
      { calculatePixelDifferenceRate, timelineDiffHistogramRate },
      { calculateTimelineDiffHistogram },
    ] = await Promise.all([
      import('/src/lib/media/timelineDiff.ts'),
      import('/src/lib/media/timelineDiffHistogram.ts'),
    ])
    const videos = ['a', 'b'].map((side) =>
      document.querySelector<HTMLVideoElement>(`video[data-track="${side}"]`)!,
    )
    const { videoWidth: width, videoHeight: height } = videos[0]
    const context = new OffscreenCanvas(width, height).getContext('2d')!
    const [a, b] = videos.map((video) => {
      context.drawImage(video, 0, 0, width, height)
      return context.getImageData(0, 0, width, height).data
    })
    const histogram = calculateTimelineDiffHistogram(a, b, true)
    return Array.from({ length: 101 }, (_, step) => ({
      expected: calculatePixelDifferenceRate(a, b, width, height, step / 100, true),
      actual: timelineDiffHistogramRate(histogram, step / 100),
    }))
  })
  expect(comparisons[0].expected).toBeGreaterThan(0)
  expect(comparisons.map(({ actual }) => actual)).toEqual(
    comparisons.map(({ expected }) => expected),
  )
})

test('cancels a high-resolution analysis and keeps partial results', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()

  await uploadToTrack(page, 'Media A', 'long-quality-high.webm')
  await page.getByRole('button', { name: 'Analysis resolution', exact: true }).click()
  await page.getByRole('menuitemradio', { name: 'Full', exact: true }).click()
  await uploadToTrack(page, 'Media B', 'long-quality-low.webm')

  const cancelButton = page.getByRole('button', { name: 'Cancel' })
  await expect(cancelButton).toBeVisible()
  await waitForAnalysisProgress(page)
  await cancelButton.click()
  await expect(page.getByText('Partial results', { exact: true }).first()).toBeVisible({
    timeout: 60_000,
  })
  await expect(page.getByText(/^Scanned [1-9]\d?%$/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Analyze', exact: true })).toBeEnabled()

  const lane = page.getByRole('img', { name: /Read-only A\/B difference lane/ })
  const pixelCounts = await lane.evaluate((canvas: HTMLCanvasElement) => {
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Difference lane canvas was not available')
    const { data, width } = context.getImageData(0, 1, canvas.width, 1)
    let analyzedNeutral = 0
    let unanalyzed = 0
    for (let offset = 0; offset < width * 4; offset += 4) {
      const red = data[offset]
      const green = data[offset + 1]
      const blue = data[offset + 2]
      if (red >= 45 && red <= 60 && green >= 58 && green <= 73 && blue >= 68 && blue <= 85) {
        analyzedNeutral++
      }
      if (red >= 20 && red <= 30 && green >= 29 && green <= 39 && blue >= 38 && blue <= 48) {
        unanalyzed++
      }
    }
    return { analyzedNeutral, unanalyzed }
  })
  expect(pixelCounts.analyzedNeutral).toBeGreaterThan(0)
  expect(pixelCounts.unanalyzed).toBeGreaterThan(0)
})

test('marks results outdated when clip media is replaced during analysis', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()

  await uploadToTrack(page, 'Media A', 'long-quality-high.webm')
  await page.getByRole('button', { name: 'Analysis resolution', exact: true }).click()
  await page.getByRole('menuitemradio', { name: 'Full', exact: true }).click()
  await uploadToTrack(page, 'Media B', 'long-quality-low.webm')
  await waitForAnalysisProgress(page)

  await page.locator('[data-clip]').first().click({ button: 'right' })
  await page.getByText('Replace Media', { exact: true }).hover()
  await page.getByRole('button', { name: 'long-quality-low.webm', exact: true }).click()
  await expect(page.getByText('Outdated', { exact: true }).first()).toBeVisible()
  await expect(page.getByRole('button', { name: 'Next highlighted interval' })).toBeDisabled()
})

test('clears session results after switching projects during analysis', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()

  await uploadToTrack(page, 'Media A', 'long-quality-high.webm')
  await page.getByRole('button', { name: 'Analysis resolution', exact: true }).click()
  await page.getByRole('menuitemradio', { name: 'Full', exact: true }).click()
  await uploadToTrack(page, 'Media B', 'long-quality-low.webm')
  await waitForAnalysisProgress(page)

  await page.getByRole('button', { name: 'Projects', exact: true }).click()
  const projectDialog = page.getByRole('dialog')
  await expect(projectDialog).toBeVisible()
  await projectDialog.getByRole('button', { name: 'New Project' }).click()
  await expect(page.getByText('Outdated', { exact: true }).first()).toBeVisible()
  await expect(page.getByRole('button', { name: 'Next highlighted interval' })).toBeDisabled()
})

for (const dpr of [1, 2]) {
  test.describe('Difference lane at device scale ' + dpr, () => {
    test.use({ deviceScaleFactor: dpr })
    test('preserves a one-frame highlight after analyzing a long low-zoom sequence', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto('/')
      await page.getByRole('button', { name: 'Hide filmstrip' }).click()

      await uploadToTrack(page, 'Media A', 'duration-75s-a.webm')
      await uploadToTrack(page, 'Media B', 'duration-75s-b.webm')
      await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible({
        timeout: 90_000,
      })
      await expect(page.getByRole('button', { name: 'Next highlighted interval' })).toBeEnabled()

      const lane = page.getByRole('img', { name: /Read-only A\/B difference lane/ })
      await lane.evaluate((canvas: HTMLCanvasElement) => {
        const laneWidth = Number.parseFloat(canvas.parentElement?.style.width ?? '0')
        const pixelsPerSecond = laneWidth / 75
        const rect = canvas.getBoundingClientRect()
        canvas.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            clientX: rect.left + 30.02 * pixelsPerSecond,
            clientY: rect.top + 16,
          }),
        )
      })
      await expect(lane).toHaveAttribute('title', /30\.000–30\.042s.*100\.00%/)

      const zoomOut = page.locator('button:has(svg.lucide-zoom-out)')
      for (let step = 0; step < 30; step++) await zoomOut.click()
      await expect
        .poll(() =>
          lane.evaluate((canvas: HTMLCanvasElement) => {
            const context = canvas.getContext('2d')
            if (!context) return 0
            const { data, width } = context.getImageData(0, 0, canvas.width, 1)
            let highlightedPixels = 0
            for (let offset = 0; offset < width * 4; offset += 4) {
              if (data[offset] > 120 && data[offset] > data[offset + 1] * 1.5) highlightedPixels++
            }
            return highlightedPixels
          }),
        )
        .toBeGreaterThan(0)
      // 30秒の差分が列の内部に入るズームで、列の左端から移動する。
      const expectedPixelsPerSecond = dpr === 2 ? 5.25 : 5.15
      await page.evaluate(
        async (pixelsPerSecond) =>
          (await import('/src/stores/timelineStore.ts')).useTimelineStore
            .getState()
            .setZoom(pixelsPerSecond / 50),
        expectedPixelsPerSecond,
      )
      await expect
        .poll(() =>
          lane.evaluate((element) => Number.parseFloat(element.parentElement?.style.width ?? '0')),
        )
        .toBeCloseTo(75 * expectedPixelsPerSecond, 3)
      const point = await lane.evaluate((element: HTMLCanvasElement, dpr) => {
        const rect = element.getBoundingClientRect()
        const width = Number.parseFloat(element.parentElement!.style.width)
        const pixelsPerSecond = width / 75
        const column = Math.floor((30 * pixelsPerSecond * element.width) / rect.width)
        return {
          x: rect.left + ((column + (dpr === 2 ? 0.7 : 0.1)) * rect.width) / element.width,
          y: rect.top + rect.height / 2,
        }
      }, dpr)
      await page.mouse.move(point.x, point.y)
      await expect(lane).toHaveAttribute('title', /30\.000–30\.042s.*100\.00%/)
      await page.mouse.click(point.x, point.y)
      await expect
        .poll(() =>
          page.evaluate(
            async () =>
              (await import('/src/stores/playbackStore.ts')).usePlaybackStore.getState()
                .currentTime,
          ),
        )
        .toBeCloseTo(30 + 1 / 48, 3)
      const fps = await page.evaluate(
        async () =>
          (await import('/src/stores/timelineStore.ts')).useTimelineStore.getState().frameRate,
      )
      await page.keyboard.press('PageUp')
      await expect
        .poll(() =>
          page.evaluate(
            async () =>
              (await import('/src/stores/playbackStore.ts')).usePlaybackStore.getState()
                .currentTime,
          ),
        )
        .toBeCloseTo(30 - 1 / fps, 3)
    })
  })
}

test('keeps the single changed source frame at its trimmed and retimed timeline position', async ({
  page,
}) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()
  await uploadToTrack(page, 'Media A', 'duration-75s-a.webm')
  await uploadToTrack(page, 'Media B', 'duration-75s-b.webm')
  // ファイル選択後、両方のクリップを配置し終えてからトリムと速度を変更する。
  await expect(page.locator('[data-clip]')).toHaveCount(2)
  await page.evaluate(async () => {
    const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
    useTimelineStore.setState(({ tracks }) => ({
      duration: 2,
      tracks: tracks.map((track) => ({
        ...track,
        clips: track.clips.map((clip) =>
          track.type === 'b'
            ? { ...clip, inPoint: 29, outPoint: 33, endTime: 2, speed: 2 }
            : { ...clip, outPoint: 2, endTime: 2 },
        ),
      })),
    }))
  })
  const analyze = page.getByRole('button', { name: 'Analyze', exact: true })
  await analyze.click()
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible({ timeout: 15_000 })
  const segments = await page.evaluate(async () => {
    const { useTimelineDiffStore } = await import('/src/stores/timelineDiffStore.ts')
    return useTimelineDiffStore.getState().segments
  })
  expect(segments).toHaveLength(1)
  // Bの30秒の白フレームは、29秒から2倍速で使うと0.5秒に来る。
  expect(segments[0].startTime).toBeCloseTo(0.5, 4)
  expect(segments[0].endTime).toBeCloseTo(0.5 + 1 / 48, 3)
  expect(segments[0].maxDifferenceRate).toBe(1)
})

test('measures both resolutions on long high-resolution video and preserves lane interactions', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()

  await uploadToTrack(page, 'Media A', 'long-quality-high.webm')
  const areaThreshold = page.getByRole('slider', { name: 'Highlight area threshold' })
  await areaThreshold.focus()
  for (let step = 0; step < 4; step++) await areaThreshold.press('ArrowLeft')
  await expect(areaThreshold).toHaveValue('0')

  const resolution = page.getByRole('button', { name: 'Analysis resolution', exact: true })
  const apply = page.getByRole('button', { name: 'Apply & Analyze' })
  const timings: Record<'standard' | 'detailed', number> = { standard: 0, detailed: 0 }

  const standardStartedAt = Date.now()
  await uploadToTrack(page, 'Media B', 'long-quality-low.webm')
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible({
    timeout: 60_000,
  })
  timings.standard = Date.now() - standardStartedAt

  await resolution.click()
  await page.getByRole('menuitemradio', { name: 'Full', exact: true }).click()
  for (const width of [320, 1024, 1240, 1280, 1440]) {
    await page.setViewportSize({ width, height: 800 })
    for (const control of [
      resolution,
      apply,
      areaThreshold,
      page.getByRole('button', { name: 'Discard', exact: true }),
    ]) {
      await expect(control).toBeInViewport({ ratio: 1 })
    }
  }
  const detailedStartedAt = Date.now()
  await page.evaluate(() => {
    Reflect.set(window, '__appliedResolutions', [])
    const post = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (message, options) {
      if (message.type === 'analyze' && message.jobId?.startsWith('timeline-diff-')) {
        Reflect.get(window, '__appliedResolutions').push(message.input.resolution)
      }
      post.call(this, message, Array.isArray(options) ? { transfer: options } : options)
    }
  })
  await apply.click()
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible({
    timeout: 60_000,
  })
  timings.detailed = Date.now() - detailedStartedAt
  expect(await page.evaluate(() => Reflect.get(window, '__appliedResolutions'))).toEqual([
    'detailed',
  ])

  console.log(
    `1280x720, 24 fps, 4 s (96 frames): standard=${timings.standard} ms; detailed=${timings.detailed} ms`,
  )

  const nextInterval = page.getByRole('button', { name: 'Next highlighted interval' })
  await expect(nextInterval).toBeEnabled()
  const secondMode = page.getByRole('tablist', { name: 'Comparison modes' }).getByRole('tab').nth(1)
  await secondMode.click()
  await expect(secondMode).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible()

  const lane = page.getByRole('img', { name: /Read-only A\/B difference lane/ })
  const zoomIn = page.locator('button:has(svg.lucide-zoom-in)')
  for (let step = 0; step < 14; step++) await zoomIn.click()

  const scrollContainer = lane.locator('xpath=../../..')
  const scrollState = await scrollContainer.evaluate((element) => {
    const container = element as HTMLDivElement
    container.scrollLeft = container.scrollWidth
    return { scrollLeft: container.scrollLeft, clientWidth: container.clientWidth }
  })
  expect(scrollState.scrollLeft).toBeGreaterThan(0)

  await lane.evaluate((canvas: HTMLCanvasElement) => {
    const laneWidth = Number.parseFloat(canvas.parentElement?.style.width ?? '0')
    const pixelsPerSecond = laneWidth / 4
    const rect = canvas.getBoundingClientRect()
    canvas.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        clientX: rect.left + 3.75 * pixelsPerSecond,
        clientY: rect.top + 16,
      }),
    )
  })
  await expect(lane).toHaveAttribute('title', /3\.\d{3}–3\.\d{3}s/)

  const zoomOut = page.locator('button:has(svg.lucide-zoom-out)')
  for (let step = 0; step < 30; step++) await zoomOut.click()
  await expect
    .poll(() =>
      lane.evaluate((canvas: HTMLCanvasElement) => {
        const context = canvas.getContext('2d')
        if (!context) return 0
        const { data, width } = context.getImageData(0, 0, canvas.width, 1)
        let highlightedPixels = 0
        for (let offset = 0; offset < width * 4; offset += 4) {
          if (data[offset] > 120 && data[offset] > data[offset + 1] * 1.5) highlightedPixels++
        }
        return highlightedPixels
      }),
    )
    .toBeGreaterThan(0)
})

test('repaints a completed lane when restoring the other resolution at a new pixel threshold', async ({
  page,
}) => {
  await page.route('**/restore-lane.html', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }),
  )
  await page.goto('/restore-lane.html')
  await page.evaluate(async () => {
    const { mountTimelineDiffProgressFixture, useTimelineDiffStore } =
      await import('/e2e/timelineDiffProgressFixture.tsx')
    mountTimelineDiffProgressFixture()
    const store = useTimelineDiffStore.getState()
    const finish = (fingerprint: string, changed: boolean) => {
      const counts = new Uint32Array(102)
      if (changed) counts[50] = 1
      store.beginAnalysis(fingerprint, fingerprint)
      store.receiveFrames(
        fingerprint,
        {
          startIndex: 0,
          frames: [
            {
              startTime: 0,
              endTime: 10,
              sampleTime: 5,
              status: 'compared',
              differenceRate: changed ? 1 : 0,
              histogram: { counts, pixelCount: 1 },
            },
          ],
        },
        1,
      )
      store.finishAnalysis(fingerprint, 'complete')
    }
    finish('standard', false)
    store.setResolution('detailed')
    finish('full', true)
    store.setColorThreshold(0.3)
  })

  const lane = page.getByRole('img', { name: /Read-only A\/B difference lane/ })
  const showsHighlight = () =>
    lane.evaluate((canvas: HTMLCanvasElement) => {
      const [red, green] = canvas.getContext('2d')!.getImageData(canvas.width / 2, 5, 1, 1).data
      return red > green * 1.5
    })
  const next = page.getByRole('button', { name: 'Next highlighted interval' })
  await expect(next).toBeEnabled()
  await expect.poll(showsHighlight).toBe(true)

  await page.evaluate(async () => {
    const { useTimelineDiffStore } = await import('/e2e/timelineDiffProgressFixture.tsx')
    const store = useTimelineDiffStore.getState()
    store.setResolution('standard')
    store.restoreResult('standard')
  })
  await expect(page.getByText('Complete', { exact: true })).toBeVisible()
  await expect(next).toBeDisabled()
  await expect.poll(showsHighlight).toBe(false)
})

test('resumes an unchanged prefix, keeps a highlight spanning the cut and invalidates edited inputs', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  const avc = await page.evaluate(
    async () => (await VideoDecoder.isConfigSupported({ codec: 'avc1.64000a' })).supported,
  )
  test.skip(!avc, 'This Chromium build does not support H.264 decoding.')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()
  // 初回の自動解析で、実際に採用した後半の件数を観測する。
  await page.evaluate(() => {
    window.Worker = class extends Worker {
      constructor(...args: ConstructorParameters<typeof Worker>) {
        super(...args)
        if (!String(args[0]).includes('timelineDiff.worker')) return
        this.addEventListener('message', ({ data }) => {
          if (data.type === 'finished') Reflect.set(window, '__timelineResult', data)
        })
      }
    }
  })
  await uploadToTrack(page, 'Media A', 'split-early-a.mp4')
  await uploadToTrack(page, 'Media B', 'split-b.mp4')
  const complete = page.getByText('Complete', { exact: true }).first()
  await expect(complete).toBeVisible({ timeout: 30000 })
  const result = await page.evaluate(() => Reflect.get(window, '__timelineResult'))
  if (process.env.VITE_PARALLEL_TIMELINE_DIFF === '0') {
    expect(result.tailFrames).toBe(0)
  } else {
    expect(result.splitIndex).toBe(50)
    expect(result.tailFrames).toBe(result.fallback?.reason === 'device' ? 0 : 50)
  }
  // 短い動画の完走とクリックの競合を避け、実測した先頭50件だけを確定した状態にする。
  const seed = () =>
    page.evaluate(async () => {
      const { useTimelineDiffStore: store } = await import('/src/stores/timelineDiffStore.ts')
      const state = store.getState()
      const { frames, segments, sourceFingerprint } = state
      if (!sourceFingerprint) throw new Error('解析済みの素材を特定できません')
      state.beginAnalysis('interrupted', sourceFingerprint)
      state.receiveFrames(
        'interrupted',
        { startIndex: 0, frames: frames.slice(0, 50) },
        frames.length,
      )
      state.finishAnalysis('interrupted', 'partial', undefined, true)
      return { frames, segments }
    })
  const expected = await seed()
  expect(expected.frames).toHaveLength(100)
  expect(expected.segments).toHaveLength(1)
  expect(expected.segments[0].startTime).toBeCloseTo(4.9)
  expect(expected.segments[0].endTime).toBeCloseTo(5.2)
  const resume = page.getByRole('button', { name: 'Resume', exact: true })
  await expect(resume).toBeVisible()
  await page.getByRole('slider', { name: 'Highlight area threshold' }).press('ArrowRight')
  await resume.click()
  await expect(complete).toBeVisible()
  const resumed = await page.evaluate(async () => {
    const { useTimelineDiffStore: store } = await import('/src/stores/timelineDiffStore.ts')
    const { frames, segments } = store.getState()
    return { frames, segments }
  })
  expect(resumed).toEqual(expected)
  await expect(resume).toHaveCount(0)
  await seed()
  await expect(resume).toBeVisible()
  const pixel = page.getByRole('slider', { name: 'Pixel difference threshold' })
  await pixel.press('ArrowRight')
  await expect(pixel).toHaveValue('0.11')
  await expect(resume).toBeVisible()
  await resume.click()
  await expect(complete).toBeVisible()
  await seed()
  await page.evaluate(async () => {
    const { useMediaStore: media } = await import('/src/stores/mediaStore.ts')
    const files = [...media.getState().files]
    const { file } = files[0]
    files[0] = {
      ...files[0],
      file: new File([file], file.name, { type: file.type, lastModified: file.lastModified }),
    }
    media.setState({ files })
  })
  await expect(page.getByText('Outdated', { exact: true }).first()).toBeVisible()
  await expect(resume).toHaveCount(0)
})

test('fits both comparison tracks to the viewport when opening videos of different lengths', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()
  await uploadToTrack(page, 'Media A', 'difference-a.webm')
  await page.getByRole('button', { name: 'Hide Timeline' }).click()
  await expect(page.locator('[data-timeline-scroll]')).toHaveCount(0)
  await uploadToTrack(page, 'Media B', 'duration-75s-b.webm')
  await page.getByRole('button', { name: 'Show Timeline' }).click()
  const viewport = page.locator('[data-timeline-scroll]')
  const longest = page.locator('[data-clip]').last()
  await expect(page.locator('[data-clip]')).toHaveCount(2)
  await expect
    .poll(async () => {
      const frame = await viewport.boundingBox()
      const clip = await longest.boundingBox()
      return frame && clip ? Math.abs(frame.x + frame.width - clip.x - clip.width) : 100
    })
    .toBeLessThan(3)
})

test('編集と解像度を戻すと解析を実行せず結果を復元する', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()
  await uploadToTrack(page, 'Media A', 'long-quality-high.webm')
  await uploadToTrack(page, 'Media B', 'long-quality-low.webm')
  const complete = page.getByText('Complete', { exact: true }).first()
  await expect(complete).toBeVisible({ timeout: 60_000 })

  const area = page.getByRole('slider', { name: 'Highlight area threshold' })
  await area.press('Home')
  await expect(area).toHaveValue('0')
  const next = page.getByRole('button', { name: 'Next highlighted interval' })
  const readTime = () =>
    page.evaluate(async () => {
      const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
      return usePlaybackStore.getState().currentTime
    })
  await next.click()
  const highlightTime = await readTime()

  await page.evaluate(async () => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
    const timeline = useTimelineStore.getState()
    timeline.selectClip(timeline.tracks[0].clips[0].id)
    usePlaybackStore.getState().seek(2)
    const post = Worker.prototype.postMessage
    Reflect.set(window, '__analysisJobs', 0)
    Worker.prototype.postMessage = function (message, options) {
      if (message.type === 'analyze' && message.jobId?.startsWith('timeline-diff-')) {
        Reflect.set(window, '__analysisJobs', Reflect.get(window, '__analysisJobs') + 1)
      }
      post.call(this, message, Array.isArray(options) ? { transfer: options } : options)
    }
    document.querySelector<HTMLElement>('header')?.click()
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  })
  await page.keyboard.press('s')
  await expect(page.getByText('Outdated', { exact: true }).first()).toBeVisible()
  await area.press('End')
  await expect(area).toHaveValue('0.25')
  await area.blur()
  await page.keyboard.press('Control+z')
  await expect(complete).toBeVisible()
  await expect(next).toBeDisabled()

  await area.press('Home')
  await expect(area).toHaveValue('0')
  await expect(next).toBeEnabled()

  await page.evaluate(async () => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    usePlaybackStore.getState().seek(0)
  })
  await next.click()
  expect(await readTime()).toBe(highlightTime)
  expect(await page.evaluate(() => Reflect.get(window, '__analysisJobs'))).toBe(0)

  await page.evaluate(async () => {
    const { useTimelineDiffStore } = await import('/src/stores/timelineDiffStore.ts')
    useTimelineDiffStore.getState().setResolution('detailed')
  })
  await expect(page.getByText('Outdated', { exact: true }).first()).toBeVisible()

  const resolution = page.getByRole('button', { name: 'Analysis resolution', exact: true })
  await resolution.click()
  await page.getByRole('menuitemradio', { name: '640 px', exact: true }).click()
  await expect(complete).toBeVisible()
  expect(await page.evaluate(() => Reflect.get(window, '__analysisJobs'))).toBe(0)
})

test('差分区間へボタンとショートカットで移動できる', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()
  await uploadToTrack(page, 'Media A', 'partition-a.mp4')
  await uploadToTrack(page, 'Media B', 'partition-b.mp4')
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible({ timeout: 60_000 })

  const previous = page.getByRole('button', { name: 'Previous highlighted interval' })
  const next = page.getByRole('button', { name: 'Next highlighted interval' })
  const list = page.getByRole('button', { name: 'Difference list' })
  const assertTime = (seconds: number) =>
    expect
      .poll(() =>
        page.evaluate(async () => {
          const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
          return usePlaybackStore.getState().currentTime
        }),
      )
      .toBeCloseTo(seconds, 2)
  const reset = () =>
    page.evaluate(async () => {
      const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
      usePlaybackStore.getState().seek(0)
    })

  for (const [width, height] of [
    [800, 600],
    [1024, 768],
    [1440, 900],
  ]) {
    await page.setViewportSize({ width, height })
    await reset()
    await expect(previous).toBeInViewport({ ratio: 1 })
    await expect(next).toBeInViewport({ ratio: 1 })
    await expect(list).toBeInViewport({ ratio: 1 })
    const row = page.getByRole('group', { name: 'Timeline difference controls' })
    const overlaps = await row.evaluate((element) => {
      const groups = Array.from(element.querySelectorAll('[role="group"]'))
      const overlapsAnother = (elements: Element[]) => {
        const rects = elements.map((child) => child.getBoundingClientRect())
        return rects.some((rect, index) =>
          rects
            .slice(0, index)
            .some(
              (other) =>
                rect.left < other.right &&
                other.left < rect.right &&
                rect.top < other.bottom &&
                other.top < rect.bottom,
            ),
        )
      }
      return (
        overlapsAnother(groups) ||
        groups.some((group) => overlapsAnother(Array.from(group.children)))
      )
    })
    expect(overlaps).toBe(false)
    await next.click()
    await assertTime(9.95)
    await next.click()
    await assertTime(19.95)
    await previous.click()
    await assertTime(9.95)
  }

  await page.setViewportSize({ width: 320, height: 640 })
  const setAnalysisState = (status: 'partial' | 'analyzing') =>
    page.evaluate(async (status) => {
      const { useTimelineDiffStore } = await import('/src/stores/timelineDiffStore.ts')
      // Keep the verified highlights while exercising the longest status/action combinations.
      useTimelineDiffStore.setState({ status, canResume: status === 'partial', progress: 99 })
    }, status)
  for (const status of ['partial', 'analyzing'] as const) {
    await setAnalysisState(status)
    await expect(previous).toBeInViewport({ ratio: 1 })
    await expect(next).toBeInViewport({ ratio: 1 })
    await expect(list).toBeInViewport({ ratio: 1 })
    const area = page.getByRole('slider', { name: 'Highlight area threshold' })
    await expect(
      page.getByRole('button', { name: status === 'partial' ? 'Resume' : 'Cancel', exact: true }),
    ).toBeInViewport({ ratio: 1 })
    await expect(page.getByText(/^Scanned 99%/)).toBeInViewport({ ratio: 1 })
    await expect(area).toBeInViewport({ ratio: 1 })
    await reset()
    await next.click()
    await assertTime(9.95)
    await previous.click()
    await assertTime(19.95)
  }

  await page.setViewportSize({ width: 1440, height: 900 })

  const preview = page.getByTitle('Replace Media A')
  for (const focus of [preview, page.locator('[data-timeline-panel]')]) {
    await reset()
    await focus.focus()
    await page.keyboard.press('Alt+ArrowDown')
    await assertTime(9.95)
    await page.keyboard.press('Alt+ArrowDown')
    await assertTime(19.95)
    await page.keyboard.press('Alt+ArrowUp')
    await assertTime(9.95)
  }
})

test('keeps partial results distinct and returns to the inspected peak across pages', async ({
  page,
}) => {
  await page.goto('/')
  const trigger = page.getByRole('button', { name: 'Difference list' })
  await trigger.click()
  const panel = page.getByRole('dialog', { name: 'Difference list' })
  await expect(panel.getByRole('status')).toContainText('Not analyzed')
  await page.keyboard.press('Escape')
  await uploadToTrack(page, 'Media A', 'long-quality-high.webm')
  await uploadToTrack(page, 'Media B', 'long-quality-low.webm')
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible()
  await page.evaluate(async () => {
    const { useTimelineDiffStore } = await import('/src/stores/timelineDiffStore.ts')
    useTimelineDiffStore.setState({
      status: 'partial',
      progress: 35,
      segments: Array.from({ length: 17 }, (_, i) => ({
        startTime: i / 5,
        endTime: i / 5 + 0.1,
        maxDifferenceTime: i / 5 + 0.05,
        maxDifferenceRate: 0.000001,
      })),
    })
  })
  await trigger.click()
  await expect(panel.getByRole('status')).toContainText(
    'Partial results · Scanned 35% · 17 highlighted intervals',
  )
  const rows = panel.getByRole('listitem')
  await rows.last().scrollIntoViewIfNeeded()
  await panel.getByRole('button', { name: 'Next page' }).click()
  await expect(rows.first()).toBeInViewport({ ratio: 1 })
  await expect(rows.first()).toContainText('Start 1.600 s')
  await expect(rows.first()).toContainText('Peak <0.001%')
  await page.evaluate(async () => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    usePlaybackStore.getState().play()
  })
  await rows.last().getByRole('button').click()
  await expect(panel).toBeHidden()
  expect(
    await page.evaluate(async () => {
      const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
      const { currentTime, isPlaying } = usePlaybackStore.getState()
      return [currentTime, isPlaying]
    }),
  ).toEqual([3.05, false])
  await trigger.click()
  await expect(panel.getByText('2 / 3')).toBeVisible()
  await expect(rows.last()).toBeInViewport({ ratio: 1 })
  await expect(rows.last().getByRole('button')).toHaveAttribute('aria-current', 'true')
})
