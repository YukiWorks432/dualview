import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { expect, test, type Page, type TestInfo } from '@playwright/test'

declare global {
  interface Window {
    __exportResources: {
      encoders: VideoEncoder[]
      recorders: MediaRecorder[]
      tracks: MediaStreamTrack[]
      workers: Set<Worker>
      frames: Set<VideoFrame>
    }
  }
}

async function observeResources(page: Page) {
  await page.addInitScript(() => {
    const resources = {
      encoders: [] as VideoEncoder[],
      recorders: [] as MediaRecorder[],
      tracks: [] as MediaStreamTrack[],
      workers: new Set<Worker>(),
      frames: new Set<VideoFrame>(),
    }
    window.__exportResources = resources
    window.VideoEncoder = new Proxy(window.VideoEncoder, {
      construct(target, args) {
        const encoder = Reflect.construct(target, args) as VideoEncoder
        resources.encoders.push(encoder)
        return encoder
      },
    })
    window.VideoFrame = new Proxy(window.VideoFrame, {
      construct(target, args) {
        const frame = Reflect.construct(target, args) as VideoFrame
        resources.frames.add(frame)
        const close = frame.close.bind(frame)
        frame.close = () => {
          resources.frames.delete(frame)
          close()
        }
        return frame
      },
    })
    window.MediaRecorder = new Proxy(window.MediaRecorder, {
      construct(target, args) {
        const recorder = Reflect.construct(target, args) as MediaRecorder
        resources.recorders.push(recorder)
        resources.tracks.push(...(args[0] as MediaStream).getTracks())
        return recorder
      },
    })
    window.Worker = new Proxy(window.Worker, {
      construct(target, args) {
        const worker = Reflect.construct(target, args) as Worker
        if (String(args[0]).includes('gif.worker.js')) {
          resources.workers.add(worker)
          const terminate = worker.terminate.bind(worker)
          worker.terminate = () => {
            resources.workers.delete(worker)
            terminate()
          }
        }
        return worker
      },
    })
  })
}
async function released(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(() => ({
        encoders: window.__exportResources.encoders.filter((encoder) => encoder.state !== 'closed')
          .length,
        recorders: window.__exportResources.recorders.filter(
          (recorder) => recorder.state !== 'inactive',
        ).length,
        tracks: window.__exportResources.tracks.filter((track) => track.readyState !== 'ended')
          .length,
        workers: window.__exportResources.workers.size,
        frames: window.__exportResources.frames.size,
      })),
    )
    .toEqual({ encoders: 0, recorders: 0, tracks: 0, workers: 0, frames: 0 })
}
async function waitForProject(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const module = '/src/stores/persistenceStore.ts'
        const { usePersistenceStore } = await import(module)
        const state = usePersistenceStore.getState()
        return Boolean(state.currentProjectId) && !state.isLoading
      }),
    )
    .toBe(true)
}
async function waitForSurface(page: Page, track: 'A' | 'B', presented = true) {
  await expect
    .poll(
      () =>
        page.evaluate(
          ({ track, presented }) => {
            const sources = document.querySelectorAll(
              `video[data-track="${track.toLowerCase()}"], img[data-track="${track.toLowerCase()}"], canvas[data-track="${track.toLowerCase()}"]`,
            )
            return Array.from(sources).some((source) => {
              if (source instanceof HTMLImageElement)
                return source.complete && source.naturalWidth > 0
              if (source instanceof HTMLVideoElement)
                return (
                  source.readyState >= 2 && (!presented || source.dataset.frameReady === 'true')
                )
              return (
                source instanceof HTMLCanvasElement &&
                source.width > 0 &&
                source.dataset.frameReady === 'true'
              )
            })
          },
          { track, presented },
        ),
      { timeout: 60_000 },
    )
    .toBe(true)
}
async function upload(
  page: Page,
  track: 'A' | 'B',
  file: string | { name: string; mimeType: string; buffer: Buffer },
) {
  const chooser = page.waitForEvent('filechooser')
  await page.getByText(`Media ${track}`, { exact: true }).last().click()
  await (await chooser).setFiles(file)
  await waitForSurface(page, track, false)
}
async function prepareColors(page: Page) {
  await observeResources(page)
  await page.setViewportSize({ width: 1440, height: 1100 })
  await page.goto('/')
  await waitForProject(page)
  for (const [track, color] of [
    ['A', '#f02020'],
    ['B', '#2020f0'],
  ] as const) {
    const png = await page.evaluate((color) => {
      const canvas = document.createElement('canvas')
      canvas.width = 160
      canvas.height = 90
      const context = canvas.getContext('2d')!
      context.fillStyle = color
      context.fillRect(0, 0, 160, 90)
      return canvas.toDataURL('image/png').split(',')[1]
    }, color)
    await upload(page, track, {
      name: `${track}.png`,
      mimeType: 'image/png',
      buffer: Buffer.from(png, 'base64'),
    })
  }
  await expect(page.locator('img[data-track="a"]').first()).toBeVisible()
  await expect(page.locator('img[data-track="b"]').first()).toBeVisible()
  // Short fixed clips keep artifact assertions independent of the image import default duration.
  await page.evaluate(async () => {
    const mediaPath = '/src/stores/mediaStore.ts'
    const timelinePath = '/src/stores/timelineStore.ts'
    const projectPath = '/src/stores/projectStore.ts'
    const { useMediaStore } = await import(mediaPath)
    const { useTimelineStore } = await import(timelinePath)
    const { useProjectStore } = await import(projectPath)
    useMediaStore.setState({
      files: useMediaStore.getState().files.map((file: object) => ({ ...file, duration: 1 })),
    })
    useTimelineStore.setState({
      duration: 1,
      tracks: useTimelineStore.getState().tracks.map((track: { clips: object[] }) => ({
        ...track,
        clips: track.clips.map((clip) => ({ ...clip, inPoint: 0, outPoint: 1, duration: 1 })),
      })),
    })
    useProjectStore
      .getState()
      .setExportSettings({ videoLoops: 1, sweepsPerLoop: 1, gifPreset: 'small' })
  })
  await page.getByTitle('Export (E)').click()
  await expect(page.getByRole('dialog')).toBeVisible()
}
async function download(page: Page, label: string, info: TestInfo, name: string) {
  const pending = page.waitForEvent('download')
  await page.getByRole('dialog').getByRole('button', { name: label, exact: true }).click()
  const artifact = await pending
  const file = info.outputPath(name)
  await artifact.saveAs(file)
  await info.attach(name, { path: file })
  return readFile(file)
}
async function inspectVideo(page: Page, bytes: Buffer, mime: string, time = 0.25) {
  return page.evaluate(
    async ({ bytes, mime, time }) => {
      const { inspectEncodedVideo } = await import('/e2e/videoInspection.ts')
      return inspectEncodedVideo(bytes, mime, time)
    },
    { bytes: Array.from(bytes), mime, time },
  )
}
async function inspectGif(page: Page, bytes: Buffer, times: number[] = []) {
  return page.evaluate(
    async ({ bytes, times }) => {
      const samples: number[][] = []
      // Chromium's native decoder checks the actual encoded frames and their timing.
      const ImageDecoder = (window as unknown as { ImageDecoder: new (config: object) => any })
        .ImageDecoder
      const decoder = new ImageDecoder({ data: new Uint8Array(bytes), type: 'image/gif' })
      try {
        await decoder.tracks.ready
        const count = decoder.tracks.selectedTrack.frameCount
        let duration = 0
        let sample: number[] = []
        let right: number[] = []
        let first: number[] = []
        let last: number[] = []
        let width = 0
        let height = 0
        for (let index = 0; index < count; index++) {
          const { image } = await decoder.decode({ frameIndex: index })
          try {
            duration += image.duration
            width = image.displayWidth
            height = image.displayHeight
            const requested = times.some(
              (time) => time * 1e6 >= duration - image.duration && time * 1e6 < duration,
            )
            if (requested || index === 0 || index === 3 || index === count - 1) {
              const canvas = document.createElement('canvas')
              canvas.width = width
              canvas.height = height
              const context = canvas.getContext('2d')!
              context.drawImage(image, 0, 0)
              const pixel = Array.from(
                context.getImageData(Math.round(width * 0.2), Math.round(height * 0.5), 1, 1).data,
              )
              if (index === 3) {
                sample = pixel
                right = Array.from(
                  context.getImageData(Math.round(width * 0.9), Math.round(height * 0.5), 1, 1)
                    .data,
                )
              }
              if (requested) samples.push(pixel)
              if (index === 0) first = pixel
              if (index === count - 1) last = pixel
            }
          } finally {
            image.close()
          }
        }
        return { count, duration, width, height, sample, right, first, last, samples }
      } finally {
        decoder.close()
      }
    },
    { bytes: Array.from(bytes), times },
  )
}
function isColor(pixel: number[], color: 'red' | 'blue') {
  const expected = color === 'red' ? [240, 32, 32] : [32, 32, 240]
  expected.forEach((channel, index) => expect(Math.abs(pixel[index] - channel)).toBeLessThan(35))
}

test('MP4 and GIF artifacts do not depend on WebM and release resources on repeated exports', async ({
  page,
}, info) => {
  await prepareColors(page)
  await page.evaluate(() => {
    MediaRecorder.isTypeSupported = () => false
  })
  const dialog = page.getByRole('dialog')
  for (const source of ['A Only', 'B Only', 'Comparison']) {
    await dialog.getByRole('button', { name: source, exact: true }).click()
    await dialog.getByRole('button', { name: 'MP4', exact: true }).click()
    const mp4 = await download(page, 'Export', info, `${source}.mp4`)
    expect(mp4.toString('ascii', 4, 8)).toBe('ftyp')
    const result = await inspectVideo(page, mp4, 'video/mp4')
    expect(result.width).toBe(1920)
    expect(result.height).toBe(1080)
    expect(result.duration).toBeCloseTo(1, 1)
    isColor(result.left, source === 'B Only' ? 'blue' : 'red')
    isColor(result.right, source === 'A Only' ? 'red' : 'blue')
    await released(page)
    await dialog.getByRole('button', { name: 'Export Another' }).click()
  }
  await dialog.getByRole('button', { name: 'GIF', exact: true }).click()
  await page.route('**/gif.worker.js', (route) => route.abort())
  await dialog.getByRole('button', { name: 'Export', exact: true }).click()
  await expect(dialog.getByRole('alert')).toContainText('GIF worker failed')
  await released(page)
  await page.unroute('**/gif.worker.js')
  await page.route('**/gif.worker.js', async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, body: 'self.onmessage = () => {}' })
  })
  await dialog.getByRole('button', { name: 'Export', exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__exportResources.workers.size > 0)).toBe(true)
  await expect(dialog.getByRole('button', { name: 'Exporting...' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog.getByRole('button', { name: 'Export', exact: true })).toBeEnabled()
  await released(page)
  await page.unroute('**/gif.worker.js')
  const gif = await download(page, 'Export', info, 'comparison.gif')
  expect(gif.toString('ascii', 0, 6)).toBe('GIF89a')
  const result = await inspectGif(page, gif)
  expect(result).toMatchObject({ count: 10, duration: 1_000_000, width: 320, height: 180 })
  isColor(result.sample, 'red')
  await released(page)
  for (const source of ['A Only', 'B Only']) {
    await dialog.getByRole('button', { name: 'Export Another' }).click()
    await dialog.getByRole('button', { name: source, exact: true }).click()
    const gif = await download(page, 'Export', info, `${source}.gif`)
    const result = await inspectGif(page, gif)
    expect(result).toMatchObject({ count: 10, duration: 1_000_000, width: 320, height: 180 })
    isColor(result.sample, source === 'A Only' ? 'red' : 'blue')
    isColor(result.right, source === 'A Only' ? 'red' : 'blue')
    await released(page)
  }
  expect(await page.evaluate(() => window.__exportResources.recorders.length)).toBe(0)
})

test('WebMの境界が動いても比較位置と自動保存した設定を保持する', async ({ page }, info) => {
  await prepareColors(page)
  const id = await page.evaluate(async () => {
    const { useProjectStore } = await import('/src/stores/projectStore.ts')
    const { usePersistenceStore } = await import('/src/stores/persistenceStore.ts')
    useProjectStore.getState().setSliderPosition(75)
    useProjectStore.getState().setExportSettings({ sweepStyle: 'horizontal', resolution: '720p' })
    useProjectStore.subscribe(({ sliderPosition }) => {
      if (sliderPosition !== 75) document.body.dataset.unexpectedSlider = String(sliderPosition)
    })
    return usePersistenceStore.getState().currentProjectId!
  })
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'WebM', exact: true }).click()
  const webm = await download(page, 'Export', info, 'sweep.webm')
  isColor((await inspectVideo(page, webm, 'video/webm', 0.05)).center, 'blue')
  isColor((await inspectVideo(page, webm, 'video/webm', 0.45)).center, 'red')
  await expect(page.getByText('Saved locally', { exact: true })).toBeVisible()
  expect(await page.locator('body').getAttribute('data-unexpected-slider')).toBeNull()
  await page.reload()
  await waitForProject(page)
  const restored = await page.evaluate(async (id) => {
    const { useProjectStore } = await import('/src/stores/projectStore.ts')
    const { usePersistenceStore } = await import('/src/stores/persistenceStore.ts')
    await usePersistenceStore.getState().loadProject(id)
    return useProjectStore.getState().sliderPosition
  }, id)
  expect(restored).toBe(75)
})

test('cancelled WebM, transitions and stitch can be followed by valid exports', async ({
  page,
}, info) => {
  await prepareColors(page)
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'WebM', exact: true }).click()
  await page.evaluate(async () => {
    const module = '/src/stores/projectStore.ts'
    const { useProjectStore } = await import(module)
    useProjectStore.getState().setExportSettings({ videoLoops: 30 })
  })
  await dialog.getByRole('button', { name: 'Export', exact: true }).click()
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.__exportResources.recorders.some((recorder) => recorder.state === 'recording'),
      ),
    )
    .toBe(true)
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog.getByRole('button', { name: 'Export', exact: true })).toBeEnabled()
  await released(page)
  // A constant source makes pixel assertions independent of real-time recorder startup latency.
  await dialog.getByRole('button', { name: 'A Only', exact: true }).click()
  const webm = await download(page, 'Export', info, 'a-only.webm')
  expect(webm.subarray(0, 4).toString('hex')).toBe('1a45dfa3')
  const recorded = await inspectVideo(page, webm, 'video/webm')
  expect(recorded.width).toBe(1920)
  expect(recorded.height).toBe(1080)
  isColor(recorded.left, 'red')
  isColor(recorded.right, 'red')
  await released(page)
  await dialog.getByRole('tab', { name: 'FX', exact: true }).click()
  await dialog.getByRole('button', { name: 'Trans Only' }).click()
  const transition = await download(page, 'Export FX', info, 'transition.mp4')
  const first = await inspectVideo(page, transition, 'video/mp4', 0.001)
  const last = await inspectVideo(page, transition, 'video/mp4', 1.45)
  expect(first.duration).toBeCloseTo(1.5, 1)
  isColor(first.left, 'red')
  isColor(last.left, 'blue')
  await released(page)
  await dialog.getByRole('button', { name: 'GIF', exact: true }).click()
  const transitionGif = await download(page, 'Export FX', info, 'transition.gif')
  const gifFrames = await inspectGif(page, transitionGif)
  expect(gifFrames).toMatchObject({ width: 480, height: 270, count: 18, duration: 1_500_000 })
  isColor(gifFrames.first, 'red')
  isColor(gifFrames.last, 'blue')
  await released(page)
  await dialog.getByRole('tab', { name: 'Stitch', exact: true }).click()
  await dialog.getByRole('button', { name: '720P', exact: true }).click()
  const stitched = await download(page, 'Export Stitched Video', info, 'stitched.mp4')
  const stitch = await inspectVideo(page, stitched, 'video/mp4')
  expect(stitch.width).toBe(1280)
  expect(stitch.height).toBe(720)
  expect(stitch.duration).toBeCloseTo(1, 1)
  isColor(stitch.left, 'red')
  isColor(stitch.right, 'red')
  await released(page)
})

test('ProRes retains Image/PDF output and refuses every animated path', async ({ page }, info) => {
  await observeResources(page)
  await page.setViewportSize({ width: 1440, height: 1100 })
  await page.goto('/')
  await waitForProject(page)
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()
  await upload(page, 'A', path.join(process.cwd(), 'e2e/fixtures/difference-a.webm'))
  await upload(page, 'B', path.join(process.cwd(), 'e2e/fixtures/difference-b.mov'))
  await expect(page.locator('canvas[data-track="b"]').first()).toHaveAttribute(
    'data-frame-ready',
    'true',
    { timeout: 60_000 },
  )
  // Present a known differing frame after both imports. Initial native video
  // callbacks may precede the preview's observer while the video stays paused.
  const nextDifference = page.getByRole('button', { name: 'Next highlighted interval' })
  await expect(nextDifference).toBeEnabled({ timeout: 60_000 })
  await nextDifference.click()
  await waitForSurface(page, 'A')
  await waitForSurface(page, 'B')
  await page.evaluate(async () => {
    const { useProjectStore } = await import('/src/stores/projectStore.ts')
    useProjectStore.getState().setSliderPosition(75)
  })
  await page.getByTitle('Export (E)').click()
  const dialog = page.getByRole('dialog')
  for (const format of ['MP4', 'GIF', 'WebM']) {
    await dialog.getByRole('button', { name: format, exact: true }).click()
    await dialog.getByRole('button', { name: 'Export', exact: true }).click()
    await expect(dialog.getByRole('alert')).toContainText('ProRes')
    expect(
      await page.evaluate(
        async () =>
          (await import('/src/stores/projectStore.ts')).useProjectStore.getState().sliderPosition,
      ),
    ).toBe(75)
  }
  await dialog.getByRole('tab', { name: 'FX', exact: true }).click()
  await dialog.getByRole('button', { name: 'Export FX', exact: true }).click()
  await expect(dialog.getByRole('alert')).toContainText('ProRes')
  await dialog.getByRole('tab', { name: 'Stitch', exact: true }).click()
  await dialog.getByRole('button', { name: /Track B/ }).click()
  await dialog.getByRole('button', { name: 'Export Stitched Video', exact: true }).click()
  await expect(dialog.getByRole('alert')).toContainText('ProRes')
  await dialog.getByRole('tab', { name: 'Image', exact: true }).click()
  await dialog.getByRole('button', { name: 'B Only', exact: true }).click()
  const png = await download(page, 'Download', info, 'prores.png')
  expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  expect(png.readUInt32BE(16)).toBe(1920)
  expect(png.readUInt32BE(20)).toBe(1080)
  const pixelsMatch = await page.evaluate(async (bytes) => {
    const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' }))
    try {
      const output = document.createElement('canvas')
      output.width = bitmap.width
      output.height = bitmap.height
      const out = output.getContext('2d')!
      out.drawImage(bitmap, 0, 0)
      const source = document.querySelector('canvas[data-track="b"]') as HTMLCanvasElement
      const expected = document.createElement('canvas')
      expected.width = output.width
      expected.height = output.height
      const reference = expected.getContext('2d')!
      reference.fillStyle = '#000'
      reference.fillRect(0, 0, expected.width, expected.height)
      const scale = Math.min(expected.width / source.width, expected.height / source.height)
      reference.drawImage(
        source,
        (expected.width - source.width * scale) / 2,
        (expected.height - source.height * scale) / 2,
        source.width * scale,
        source.height * scale,
      )
      const actualPixels = out.getImageData(0, 0, output.width, output.height).data
      const expectedPixels = reference.getImageData(0, 0, output.width, output.height).data
      return actualPixels.every((channel, index) => channel === expectedPixels[index])
    } finally {
      bitmap.close()
    }
  }, Array.from(png))
  expect(pixelsMatch).toBe(true)
  await dialog.getByRole('tab', { name: 'PDF', exact: true }).click()
  const pdf = await download(page, 'Generate PDF', info, 'prores.pdf')
  expect(pdf.toString('ascii', 0, 5)).toBe('%PDF-')
  expect(pdf.toString('latin1')).toContain('/Subtype /Image')
  await released(page)
})

async function openVideoTransitions(page: Page, sourceB: string) {
  await observeResources(page)
  await page.setViewportSize({ width: 1440, height: 1100 })
  await page.goto('/')
  await waitForProject(page)
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()
  await upload(page, 'A', path.join(process.cwd(), 'e2e/fixtures/transition-red.webm'))
  await upload(page, 'B', path.join(process.cwd(), 'e2e/fixtures', sourceB))
  // B の取り込み中は両側に A が表示される。別々の素材の先頭フレームが揃うまで待つ。
  await page.waitForFunction(
    () => {
      const presentedMedia = (track: string) => {
        const video = document.querySelector<HTMLVideoElement>(`video[data-track="${track}"]`)
        if (!video || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return
        const { frameReady, frameSourceMediaId, framePresentedMediaId } = video.dataset
        if (frameReady === 'true' && frameSourceMediaId === framePresentedMediaId)
          return frameSourceMediaId
      }
      const a = presentedMedia('a')
      const b = presentedMedia('b')
      return Boolean(a && b && a !== b)
    },
    undefined,
    { timeout: 60_000 },
  )
  await page.getByTitle('Export (E)').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('tab', { name: 'FX', exact: true }).click()
  return dialog
}

test('Sequentialの切り替え終了フレームからBだけを描く', async ({ page }, info) => {
  test.slow()
  // 先頭フレームが先に表示され、読み込み完了のイベントが遅れて届く場合も検証する。
  await page.addInitScript(() => {
    document.addEventListener(
      'loadeddata',
      (event) => {
        const video = event.target
        if (!event.isTrusted || !(video instanceof HTMLVideoElement) || video.dataset.track !== 'a')
          return
        event.stopImmediatePropagation()
        requestAnimationFrame(() => {
          requestAnimationFrame(() => video.dispatchEvent(new Event('loadeddata')))
        })
      },
      true,
    )
  })
  const dialog = await openVideoTransitions(page, 'transition-blue.webm')
  await dialog.getByRole('button', { name: 'Wipe', exact: true }).click()
  await dialog.getByRole('button', { name: 'Right', exact: true }).click()
  const duration = dialog.locator('#transition-export-duration')
  await duration.press('Home')
  await duration.press('ArrowRight')
  await expect(dialog.getByText('Duration: 0.6s')).toBeVisible()
  const mp4 = await download(page, 'Export FX', info, 'wipe.mp4')
  // 4秒のAから0.6秒で切り替わる。30 fps の138番目（0始まり）のフレームを復号する。
  const boundary = await inspectVideo(page, mp4, 'video/mp4', 4.61)
  expect(boundary.frameTimestamp).toBeCloseTo(4.6, 3)
  isColor(boundary.left, 'blue')
  isColor(boundary.right, 'blue')
  await released(page)
})

for (const mode of ['Loop A↔B', 'Overlap']) {
  test(`MP4とGIFで ${mode} の切り替え時刻と素材位置を保つ`, async ({ page }, info) => {
    test.slow()
    const loop = mode === 'Loop A↔B'
    const dialog = await openVideoTransitions(
      page,
      loop ? 'transition-blue.webm' : 'playback-colors.webm',
    )
    await dialog.getByRole('button', { name: mode, exact: true }).click()
    const duration = dialog.locator('#transition-export-duration')
    await duration.press('Home')
    for (let i = 0; i < 5; i++) await duration.press('ArrowRight')
    await expect(dialog.getByText('Duration: 1.0s')).toBeVisible()
    // Bは冒頭が赤で2秒から青。Overlapの出力4秒ではBを2.25秒再生している。
    const times = loop ? [0.01, 1.01, 2.01] : [0.01, 4.01]
    const expected = loop ? 6 : 4.5
    const mp4 = await download(page, 'Export FX', info, 'fx.mp4')
    const frames = []
    for (const time of times) frames.push(await inspectVideo(page, mp4, 'video/mp4', time))
    expect(frames[0].duration).toBeCloseTo(expected, 1)
    await released(page)
    await dialog.getByRole('button', { name: 'GIF', exact: true }).click()
    const gif = await inspectGif(page, await download(page, 'Export FX', info, 'fx.gif'), times)
    // 音声付きのBは4.008秒。12 fpsで切り上げた1フレームとGIFの丸めを許容する。
    expect(Math.abs(gif.duration / 1e6 - expected)).toBeLessThan(0.1)
    for (const pixels of [frames.map((frame) => frame.left), gif.samples]) {
      isColor(pixels[0], 'red')
      isColor(pixels[1], 'blue')
      if (loop) isColor(pixels[2], 'red')
    }
    await released(page)
  })
}

test('SequentialはAとBの間に切り替え時間を加える', async ({ page }, info) => {
  await prepareColors(page)
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('tab', { name: 'FX', exact: true }).click()
  await dialog.getByRole('button', { name: 'GIF', exact: true }).click()
  const gif = await inspectGif(page, await download(page, 'Export FX', info, 'sequential.gif'))
  expect(gif.duration).toBe(3_500_000)
  isColor(gif.first, 'red')
  isColor(gif.last, 'blue')
  await released(page)
})

test('生成物の読取はシーク表示に依存せず既知の黒・白・黒フレームを復号する', async ({ page }) => {
  await page.goto('/')
  const bytes = await readFile(path.join(process.cwd(), 'e2e/fixtures/difference-brief.webm'))
  for (const [time, expected] of [
    [0.6, 0],
    [0.35, 255],
    [0.1, 0],
    [0.35, 255],
  ]) {
    const frame = await inspectVideo(page, bytes, 'video/webm', time)
    expect(frame.width).toBe(64)
    expect(frame.height).toBe(64)
    expect(Math.abs(frame.duration - 0.75)).toBeLessThan(0.04)
    expect(frame.frameTimestamp).toBeLessThanOrEqual(time)
    expect(frame.frameTimestamp + frame.frameDuration).toBeGreaterThan(time)
    expect(frame.coloredPixels).toBe(0)
    expect(Math.abs(frame.left[0] - expected)).toBeLessThan(10)
  }
})

test('native video seeking preserves black-white-black frames and excludes paused difference rectangles', async ({
  page,
}, info) => {
  await observeResources(page)
  await page.setViewportSize({ width: 1440, height: 1100 })
  await page.goto('/')
  await waitForProject(page)
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()
  await upload(page, 'A', path.join(process.cwd(), 'e2e/fixtures/difference-brief.webm'))
  await upload(page, 'B', path.join(process.cwd(), 'e2e/fixtures/difference-a.webm'))
  const nextDifference = page.getByRole('button', { name: 'Next highlighted interval' })
  await expect(nextDifference).toBeEnabled({ timeout: 60_000 })
  await nextDifference.click()
  await waitForSurface(page, 'A')
  await waitForSurface(page, 'B')
  await expect(page.getByTestId('difference-regions-overlay').first()).toBeVisible()
  const initialTime = await page
    .locator('video[data-track="a"]')
    .first()
    .evaluate((video: HTMLVideoElement) => video.currentTime)
  await page.getByTitle('Export (E)').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'A Only', exact: true }).click()
  await dialog.getByRole('button', { name: 'MP4', exact: true }).click()
  const mp4 = await download(page, 'Export', info, 'native-frames.mp4')
  await dialog.getByRole('button', { name: 'Export Another' }).click()
  const repeated = await download(page, 'Export', info, 'native-immediate-repeat.mp4')
  expect(repeated.toString('ascii', 4, 8)).toBe('ftyp')

  await dialog.getByRole('button', { name: 'Export Another' }).click()
  await page.evaluate(() => {
    const encode = VideoEncoder.prototype.encode
    VideoEncoder.prototype.encode = function () {
      VideoEncoder.prototype.encode = encode
      throw new Error('Injected encode failure')
    }
  })
  await dialog.getByRole('button', { name: 'Export', exact: true }).click()
  await expect(dialog.getByRole('alert')).toContainText('Injected encode failure')
  const afterFailure = await download(page, 'Export', info, 'native-after-failure.mp4')
  expect(afterFailure.toString('ascii', 4, 8)).toBe('ftyp')

  await dialog.getByRole('button', { name: 'Export Another' }).click()
  await page.evaluate(() => {
    const flush = VideoEncoder.prototype.flush
    VideoEncoder.prototype.flush = function () {
      VideoEncoder.prototype.flush = flush
      document.documentElement.dataset.exportFlushPending = 'true'
      return new Promise(() => {})
    }
  })
  await dialog.getByRole('button', { name: 'Export', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('data-export-flush-pending', 'true')
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  const afterCancel = await download(page, 'Export', info, 'native-after-cancel.mp4')
  expect(afterCancel.toString('ascii', 4, 8)).toBe('ftyp')

  for (const output of [repeated, afterFailure, afterCancel]) {
    const frame = await inspectVideo(page, output, 'video/mp4', 0.35)
    expect(frame.coloredPixels).toBe(0)
    expect(frame.left[0]).toBeGreaterThan(245)
    expect(Math.abs(frame.duration - 0.75)).toBeLessThan(0.04)
  }
  for (const [time, expected] of [
    [0.1, 0],
    [0.35, 255],
    [0.6, 0],
  ]) {
    const frame = await inspectVideo(page, mp4, 'video/mp4', time)
    expect(frame.width).toBe(1920)
    expect(frame.height).toBe(1080)
    expect(Math.abs(frame.duration - 0.75)).toBeLessThan(0.04)
    expect(frame.coloredPixels).toBe(0)
    expect(Math.abs(frame.left[0] - expected)).toBeLessThan(10)
  }
  await released(page)
  await waitForSurface(page, 'A')
  expect(
    await page
      .locator('video[data-track="a"]')
      .first()
      .evaluate((video: HTMLVideoElement) => video.currentTime),
  ).toBeCloseTo(initialTime, 3)
})
