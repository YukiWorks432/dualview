import { expect, test, type Locator, type Page } from '@playwright/test'

declare global {
  interface Window {
    __latePresentedFrames: {
      enabled: boolean
      injected: { mediaId: string; oldMediaTime: number; newMediaTime: number }[]
    }
    __comparisonCounters: {
      blend: { callbacks: number; pending: Set<number>; peak: number }
      heatmap: { callbacks: number; pending: Set<number>; peak: number }
      split: { callbacks: number; pending: Set<number>; peak: number }
      canvases: HTMLCanvasElement[]
      outputs: number
      nativeSeeks: number
      resources: Set<object>
    }
  }
}

async function measure(page: Page) {
  await page.addInitScript(() => {
    const state = {
      blend: { callbacks: 0, pending: new Set<number>(), peak: 0 },
      heatmap: { callbacks: 0, pending: new Set<number>(), peak: 0 },
      split: { callbacks: 0, pending: new Set<number>(), peak: 0 },
      canvases: [] as HTMLCanvasElement[],
      outputs: 0,
      nativeSeeks: 0,
      resources: new Set<object>(),
    }
    window.__comparisonCounters = state
    const nativeTime = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime')!
    Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
      ...nativeTime,
      set(this: HTMLMediaElement, value: number) {
        if (this.dataset.track) state.nativeSeeks++
        nativeTime.set!.call(this, value)
      },
    })
    const request = window.requestAnimationFrame.bind(window)
    const cancel = window.cancelAnimationFrame.bind(window)
    window.requestAnimationFrame = (callback) => {
      const stack = new Error().stack ?? ''
      const group = stack.includes('DifferenceHeatmap')
        ? state.heatmap
        : stack.includes('WebGLSplitView')
          ? state.split
          : stack.includes('BlendModes')
            ? state.blend
            : null
      let id = 0
      id = request((time) => {
        if (group) {
          group.pending.delete(id)
          group.callbacks++
        }
        callback(time)
      })
      if (group) {
        group.pending.add(id)
        group.peak = Math.max(group.peak, group.pending.size)
      }
      return id
    }
    window.cancelAnimationFrame = (id) => {
      state.blend.pending.delete(id)
      state.heatmap.pending.delete(id)
      state.split.pending.delete(id)
      cancel(id)
    }
    const create = document.createElement.bind(document)
    document.createElement = ((...args: Parameters<typeof document.createElement>) => {
      const element = Reflect.apply(create, document, args)
      if (args[0] === 'canvas' && new Error().stack?.includes('DifferenceHeatmap'))
        state.canvases.push(element as HTMLCanvasElement)
      return element
    }) as typeof document.createElement
    const output = CanvasRenderingContext2D.prototype.createImageData
    CanvasRenderingContext2D.prototype.createImageData = function (...args: unknown[]) {
      if (new Error().stack?.includes('DifferenceHeatmap')) state.outputs++
      return Reflect.apply(output, this, args)
    }
    for (const [createName, deleteName] of [
      ['createTexture', 'deleteTexture'],
      ['createBuffer', 'deleteBuffer'],
      ['createProgram', 'deleteProgram'],
      ['createShader', 'deleteShader'],
    ] as const) {
      const createResource = WebGLRenderingContext.prototype[createName]
      const deleteResource = WebGLRenderingContext.prototype[deleteName]
      Object.defineProperty(WebGLRenderingContext.prototype, createName, {
        value: function (this: WebGLRenderingContext, ...args: unknown[]) {
          const resource = Reflect.apply(createResource, this, args)
          if (
            resource &&
            this.canvas instanceof HTMLCanvasElement &&
            this.canvas.closest('[data-testid="webgl-split-view"]')
          )
            state.resources.add(resource)
          return resource
        },
      })
      Object.defineProperty(WebGLRenderingContext.prototype, deleteName, {
        value: function (this: WebGLRenderingContext, resource: object) {
          state.resources.delete(resource)
          return Reflect.apply(deleteResource, this, [resource])
        },
      })
    }
  })
}

async function counters(page: Page) {
  return page.evaluate(() => {
    const s = window.__comparisonCounters
    return {
      blend: { callbacks: s.blend.callbacks, pending: s.blend.pending.size, peak: s.blend.peak },
      heatmap: {
        callbacks: s.heatmap.callbacks,
        pending: s.heatmap.pending.size,
        peak: s.heatmap.peak,
      },
      split: { callbacks: s.split.callbacks, pending: s.split.pending.size, peak: s.split.peak },
      canvases: s.canvases.length,
      allocatedCanvases: s.canvases.filter((c) => c.width > 0 && c.height > 0).length,
      outputs: s.outputs,
      nativeSeeks: s.nativeSeeks,
      resources: s.resources.size,
    }
  })
}

async function start(page: Page) {
  await page.setViewportSize({ width: 900, height: 650 })
  await page.goto('/')
  await page.waitForFunction(async () => {
    const { usePersistenceStore } = await import('/src/stores/persistenceStore.ts')
    return Boolean(usePersistenceStore.getState().currentProjectId)
  })
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()
}

async function prepareVideos(page: Page, prores: boolean) {
  await page.evaluate(async (prores) => {
    const { useMediaStore } = await import('/src/stores/mediaStore.ts')
    const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
    for (const side of ['a', 'b']) {
      const extension = prores && side === 'b' ? 'mov' : 'webm'
      const blob = await (await fetch(`/e2e/fixtures/playback-colors.${extension}`)).blob()
      const file = await useMediaStore.getState().addFile(
        new File([blob], `${side}.${extension}`, {
          type: extension === 'mov' ? 'video/quicktime' : 'video/webm',
        }),
      )
      if (!file) throw new Error('検証用動画の取込が取り消されました')
      useTimelineStore.getState().addClip(`track-${side}`, file.id, 0, file.duration!)
    }
  }, prores)
}

async function seek(page: Page, time: number) {
  await page.evaluate(async (time) => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    usePlaybackStore.getState().pause()
    usePlaybackStore.getState().seek(time)
  }, time)
}

async function pixel(source: Locator) {
  return source.evaluate((element: HTMLCanvasElement | HTMLVideoElement | HTMLImageElement) => {
    if (element instanceof HTMLVideoElement && (element.seeking || element.readyState < 2))
      return null
    if (
      element instanceof HTMLCanvasElement &&
      element.dataset.testid === 'split-analysis' &&
      element.dataset.frameReady === 'true'
    ) {
      const gl = element.getContext('webgl')
      if (!gl) return null
      const value = new Uint8Array(4)
      gl.readPixels(
        Math.floor(element.width / 2),
        Math.floor(element.height / 2),
        1,
        1,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        value,
      )
      return Array.from(value)
    }
    // Differenceの描画面は、アプリがWebGLを初期化する前にもDOMにある。
    // テスト側で先にコンテキストを作ると描画バッファーの設定を変えてしまう。
    if (
      element instanceof HTMLCanvasElement &&
      element.dataset.testid !== 'webgl-analysis' &&
      element.dataset.frameReady !== 'true'
    )
      return null
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 8
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(element, 0, 0, 8, 8)
    return Array.from(ctx.getImageData(4, 4, 1, 1).data)
  })
}

async function expectPixel(source: Locator, expected: number[], tolerance = 8) {
  try {
    await expect
      .poll(
        async () => {
          const value = await pixel(source)
          return (
            value !== null &&
            value.every((channel, i) => Math.abs(channel - expected[i]) <= tolerance)
          )
        },
        { timeout: 15_000 },
      )
      .toBe(true)
  } catch (error) {
    const snapshot = await source.evaluate(async (element) => {
      const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
      const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="split-analysis"]')
      const gl = canvas?.getContext('webgl')
      const color = new Uint8Array(4)
      if (canvas && gl)
        gl.readPixels(canvas.width >> 1, canvas.height >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, color)
      return {
        playback: usePlaybackStore.getState(),
        source: { tag: element.tagName, data: { ...(element as HTMLElement).dataset } },
        videos: Array.from(document.querySelectorAll('video')).map((video) => ({
          currentTime: video.currentTime,
          seeking: video.seeking,
          paused: video.paused,
          readyState: video.readyState,
          data: { ...video.dataset },
        })),
        analysis: {
          data: canvas ? { ...canvas.dataset } : null,
          color: Array.from(color),
          lost: gl?.isContextLost(),
          error: gl?.getError(),
        },
      }
    })
    const actual = await pixel(source)
    console.log(
      'COMPARISON_FRAME_FAILURE',
      JSON.stringify({ expected, actual, tolerance, snapshot }),
    )
    throw error
  }
}

async function splitView(page: Page) {
  await page.keyboard.press('Digit3')
  await page.evaluate(async () => {
    const { useProjectStore } = await import('/src/stores/projectStore.ts')
    useProjectStore.getState().setWebGLComparisonSettings({
      mode: 'diff-absolute',
      amplification: 1,
      threshold: 0,
      opacity: 1,
    })
  })
  await page.getByTitle('Split View: A | Analysis | B (WEBGL-011)').click()
  return page.getByTestId('webgl-split-view')
}

test('Blendはリサイズと合成方法の変更後も描画予約を一つに保ち、停止と画面離脱で解除する', async ({
  page,
}) => {
  await measure(page)
  await start(page)
  await prepareVideos(page, false)
  await page.evaluate(async () => {
    const { useProjectStore } = await import('/src/stores/projectStore.ts')
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    usePlaybackStore.getState().setSpeed(0.25)
    useProjectStore.getState().setComparisonMode('blend')
  })
  const canvas = page.getByTestId('blend-preview')
  const togglePlayback = () =>
    page.evaluate(async () => {
      const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
      usePlaybackStore.getState().togglePlay()
    })
  await expectPixel(canvas, [0, 0, 0, 255], 0)
  await togglePlayback()
  await expect.poll(async () => (await counters(page)).blend.callbacks).toBeGreaterThan(0)
  for (const width of [850, 920, 880, 900]) await page.setViewportSize({ width, height: 650 })
  await page.evaluate(async () => {
    const { useProjectStore } = await import('/src/stores/projectStore.ts')
    useProjectStore.getState().setBlendMode('screen')
  })
  await expectPixel(canvas, [255, 0, 0, 255])
  await togglePlayback()
  await expect.poll(async () => (await counters(page)).blend.pending).toBe(0)
  const paused = (await counters(page)).blend
  expect(paused.peak).toBe(1)
  await page.setViewportSize({ width: 960, height: 650 })
  await expect
    .poll(() =>
      canvas.evaluate(
        (element: HTMLCanvasElement) =>
          element.width === element.parentElement?.clientWidth &&
          element.height === element.parentElement?.clientHeight,
      ),
    )
    .toBe(true)
  await expectPixel(canvas, [255, 0, 0, 255])
  await seek(page, 2.5)
  await expectPixel(canvas, [0, 0, 255, 255])
  expect((await counters(page)).blend).toEqual(paused)

  await togglePlayback()
  await expect
    .poll(async () => (await counters(page)).blend.callbacks)
    .toBeGreaterThan(paused.callbacks)
  await page.keyboard.press('Digit1')
  await expect(canvas).toHaveCount(0)
  await expect.poll(async () => (await counters(page)).blend.pending).toBe(0)
  expect((await counters(page)).blend.peak).toBe(1)
})

test('Heatmapはサイズ・設定変更後も描画予約を一つに保ち、停止と画面離脱で資源を解放する', async ({
  page,
}, testInfo) => {
  await measure(page)
  await start(page)
  await page.evaluate(async () => {
    const { useMediaStore } = await import('/src/stores/mediaStore.ts')
    const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
    const { useProjectStore } = await import('/src/stores/projectStore.ts')
    for (const side of ['a', 'b']) {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 16
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = 'red'
      ctx.fillRect(0, 0, 16, 16)
      const blob = await new Promise<Blob>((resolve) => canvas.toBlob((blob) => resolve(blob!)))
      const media = await useMediaStore
        .getState()
        .addFile(new File([blob], `${side}.png`, { type: 'image/png' }))
      if (!media) throw new Error('検証用画像の取込が取り消されました')
      useTimelineStore.getState().addClip(`track-${side}`, media.id, 0, 30)
    }
    useProjectStore.getState().setComparisonMode('heatmap')
  })
  const canvas = page.getByTestId('difference-heatmap')
  await expectPixel(canvas, [0, 0, 255, 255], 0)
  const initial = await counters(page)
  expect(initial.allocatedCanvases).toBe(2)
  await page.evaluate(async () => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    usePlaybackStore.getState().play()
  })
  for (const width of [850, 920, 880, 900]) await page.setViewportSize({ width, height: 650 })
  await page.getByRole('button', { name: 'absolute', exact: true }).click()
  await expectPixel(canvas, [0, 0, 0, 255], 0)
  await page.getByRole('button', { name: 'amplified', exact: true }).click()
  await page.waitForTimeout(400)
  await page.evaluate(async () => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    usePlaybackStore.getState().pause()
  })
  await page.waitForTimeout(200)
  const before = await counters(page)
  await page.waitForTimeout(500)
  const after = await counters(page)
  console.log('HEATMAP_LIFECYCLE', JSON.stringify({ before, after }))
  expect(after.heatmap.callbacks).toBe(before.heatmap.callbacks)
  expect(after.heatmap.pending).toBe(0)
  expect(after.heatmap.peak).toBeLessThanOrEqual(1)
  expect(after.canvases).toBe(initial.canvases)
  expect(after.allocatedCanvases).toBe(2)
  expect(after.outputs).toBe(before.outputs)
  await expectPixel(canvas, [0, 0, 255, 255], 0)
  await testInfo.attach('heatmap-paused', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })
  await page.evaluate(async () => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    usePlaybackStore.getState().play()
  })
  await expect
    .poll(async () => (await counters(page)).heatmap.callbacks)
    .toBeGreaterThan(after.heatmap.callbacks)
  expect((await counters(page)).canvases).toBe(initial.canvases)
  await page.keyboard.press('Digit1')
  await page.waitForTimeout(200)
  const closed = await counters(page)
  await page.waitForTimeout(500)
  expect((await counters(page)).heatmap).toEqual(closed.heatmap)
  expect(closed.heatmap.pending).toBe(0)
  expect(closed.allocatedCanvases).toBe(0)
})

test('Split Viewは通常動画の左右と解析に同じ停止フレームを使い、再開・閉じる操作で描画資源を管理する', async ({
  page,
}, testInfo) => {
  await measure(page)
  await start(page)
  await prepareVideos(page, false)
  const split = await splitView(page)
  const a = split.locator('video[data-track="a"]'),
    b = split.locator('video[data-track="b"]')
  const analysis = split.getByTestId('split-analysis')
  await seek(page, 2.5)
  await expectPixel(a, [0, 0, 255, 255])
  await expectPixel(b, [0, 0, 255, 255])
  await expectPixel(analysis, [0, 0, 0, 255])
  const before = await split
    .locator('video')
    .evaluateAll((videos: HTMLVideoElement[]) =>
      videos.map((video) => ({ paused: video.paused, time: video.currentTime })),
    )
  await page.waitForTimeout(500)
  expect(
    await split
      .locator('video')
      .evaluateAll((videos: HTMLVideoElement[]) =>
        videos.map((video) => ({ paused: video.paused, time: video.currentTime })),
      ),
  ).toEqual(before)
  expect(before.every((video) => video.paused && video.time === 2.5)).toBe(true)
  await seek(page, 0.5)
  await expectPixel(a, [255, 0, 0, 255])
  await expectPixel(b, [255, 0, 0, 255])
  await expectPixel(analysis, [0, 0, 0, 255])
  for (const width of [850, 920, 880, 900]) await page.setViewportSize({ width, height: 650 })
  await page.waitForTimeout(200)
  const paused = await counters(page)
  await page.waitForTimeout(500)
  expect((await counters(page)).split.callbacks).toBe(paused.split.callbacks)
  expect(paused.split.pending).toBe(0)
  expect(paused.split.peak).toBeLessThanOrEqual(1)
  expect(paused.resources).toBeGreaterThan(0)
  await testInfo.attach('split-paused-native', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })
  await seek(page, 1.8)
  await page.evaluate(async () => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    usePlaybackStore.getState().play()
  })
  await expectPixel(a, [0, 0, 255, 255])
  await expectPixel(b, [0, 0, 255, 255])
  await page.evaluate(async () => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    usePlaybackStore.getState().pause()
  })
  await expectPixel(analysis, [0, 0, 0, 255])
  await page.getByTitle('Exit Split View').click()
  const closed = await counters(page)
  await page.waitForTimeout(500)
  expect((await counters(page)).split).toEqual(closed.split)
  expect(closed.split.pending).toBe(0)
  expect(closed.resources).toBe(0)
  console.log('SPLIT_LIFECYCLE', JSON.stringify({ paused, closed }))
  await page.getByTitle('Split View: A | Analysis | B (WEBGL-011)').click()
  await seek(page, 0.5)
  await expectPixel(split.locator('video[data-track="a"]'), [255, 0, 0, 255])
  await expectPixel(split.getByTestId('split-analysis'), [0, 0, 0, 255])
})

async function openDifferenceWithOffset(page: Page) {
  await start(page)
  await prepareVideos(page, false)
  await page.evaluate(async () => {
    const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
    const { useProjectStore } = await import('/src/stores/projectStore.ts')
    useTimelineStore.setState(({ tracks }) => ({
      tracks: tracks.map((track) =>
        track.type === 'b'
          ? { ...track, clips: track.clips.map((clip) => ({ ...clip, inPoint: 1, endTime: 3 })) }
          : track,
      ),
    }))
    useProjectStore.getState().setWebGLComparisonSettings({
      mode: 'diff-absolute',
      amplification: 1,
      threshold: 0,
      opacity: 1,
    })
  })
  await page.keyboard.press('Digit3')
  return page.getByTestId('webgl-analysis')
}

test('Differenceは停止した映像を再転送せず、次の停止位置で実画素を更新する', async ({ page }) => {
  await page.addInitScript(() => {
    let uploads = 0
    Object.defineProperty(window, '__videoTextureUploads', { get: () => uploads })
    const upload = WebGLRenderingContext.prototype.texImage2D
    WebGLRenderingContext.prototype.texImage2D = function (
      this: WebGLRenderingContext,
      ...args: unknown[]
    ) {
      if (args.at(-1) instanceof HTMLVideoElement) uploads++
      return Reflect.apply(upload, this, args)
    }
  })
  const analysis = await openDifferenceWithOffset(page)
  await seek(page, 1.5)
  // Aは赤。同じ素材のBは1秒先を表示するため青。
  await expectPixel(analysis, [255, 0, 255, 255])
  const count = () =>
    page.evaluate(
      () => (window as unknown as { __videoTextureUploads: number }).__videoTextureUploads,
    )
  const settled = await count()
  expect(settled).toBeGreaterThan(0)
  await page.waitForTimeout(350)
  expect(await count()).toBe(settled)
  await seek(page, 2.5)
  await expectPixel(analysis, [0, 0, 0, 255])
  expect(await count()).toBeGreaterThan(settled)
})

test('Differenceは停止位置でクリップを分割しても同じ画素を表示する', async ({ page }) => {
  const analysis = await openDifferenceWithOffset(page)
  await seek(page, 1.5)
  await expectPixel(analysis, [255, 0, 255, 255])

  await page.locator('[data-track-id="track-a"] [data-clip]').click({ button: 'right' })
  await page.getByText('Split at Playhead', { exact: true }).click({ timeout: 5_000 })
  await expect(page.locator('[data-clip]')).toHaveCount(3)
  // 分割前のキャンバスを読まないよう、分割後の再描画を待つ。
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  )
  await expectPixel(analysis, [255, 0, 255, 255])
})

test('Differenceは提示通知が途絶えても停止シーク後に差分画素率を更新する', async ({ page }) => {
  await page.addInitScript(() => {
    const request = HTMLVideoElement.prototype.requestVideoFrameCallback
    HTMLVideoElement.prototype.requestVideoFrameCallback = function (callback) {
      return request.call(this, (now, metadata) => {
        if (!document.documentElement.hasAttribute('data-suppress-video-presentation')) {
          callback(now, metadata)
        }
      })
    }
  })
  const analysis = await openDifferenceWithOffset(page)
  await page.evaluate(async () => {
    const { useProjectStore } = await import('/src/stores/projectStore.ts')
    useProjectStore.getState().setWebGLComparisonSettings({ showMetricsOverlay: true })
  })
  const diffPixels = page.getByText('Diff Pixels:', { exact: true }).locator('..')
  await seek(page, 1.5)
  await expectPixel(analysis, [255, 0, 255, 255])
  await expect(diffPixels).toContainText('100.0%', { timeout: 10_000 })

  // APIは利用可能なまま、ブラウザーからのフレーム提示通知だけを止める。
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-suppress-video-presentation', '')
  })
  await seek(page, 2.5)
  await expectPixel(analysis, [0, 0, 0, 255])
  await expect(diffPixels).toHaveText('Diff Pixels:0.0%', { timeout: 10_000 })
})

test('再表示後に旧PTS通知が一度届いても、新しい通知なしで現在の停止画素へ復旧する', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const state: Window['__latePresentedFrames'] = { enabled: false, injected: [] }
    window.__latePresentedFrames = state
    const previousFrames = new Map<string, VideoFrameCallbackMetadata>()
    const injectedFrames = new WeakMap<HTMLVideoElement, number>()
    const request = HTMLVideoElement.prototype.requestVideoFrameCallback
    HTMLVideoElement.prototype.requestVideoFrameCallback = function (callback) {
      return request.call(this, (now, metadata) => {
        const mediaId = this.dataset.frameSourceMediaId ?? ''
        const visible = this.getBoundingClientRect().width > 0
        if (!state.enabled) {
          if (visible && metadata.mediaTime >= 2) previousFrames.set(mediaId, metadata)
          callback(now, metadata)
          return
        }
        const previous = previousFrames.get(mediaId)
        if (!visible || !previous || this.currentTime > 0.51) {
          callback(now, metadata)
          return
        }
        let injectedFrame = injectedFrames.get(this)
        if (injectedFrame === undefined) {
          injectedFrame = metadata.presentedFrames
          injectedFrames.set(this, injectedFrame)
          state.injected.push({
            mediaId,
            oldMediaTime: previous.mediaTime,
            newMediaTime: metadata.mediaTime,
          })
        }
        // 一つの提示フレームに登録された各監視へ、実際に採取した旧通知を遅配する。
        // その後の正しい通知は渡さず、停止中に次の通知が来ない順序を固定する。
        if (metadata.presentedFrames === injectedFrame) callback(now, previous)
      })
    }
  })
  await start(page)
  await prepareVideos(page, false)
  const split = await splitView(page)
  await page.evaluate(async () => {
    const { useProjectStore } = await import('/src/stores/projectStore.ts')
    useProjectStore.getState().setWebGLComparisonSettings({ opacity: 0 })
  })
  await seek(page, 2.5)
  await expectPixel(split.getByTestId('split-analysis'), [0, 0, 255, 255])
  await page.getByTitle('Exit Split View').click()
  await page.evaluate(() => {
    window.__latePresentedFrames.enabled = true
  })
  await page.getByTitle('Split View: A | Analysis | B (WEBGL-011)').click()
  await seek(page, 0.5)
  await expect.poll(() => page.evaluate(() => window.__latePresentedFrames.injected.length)).toBe(2)
  await expectPixel(split.locator('video[data-track="a"]'), [255, 0, 0, 255])
  await expectPixel(split.locator('video[data-track="b"]'), [255, 0, 0, 255])
  console.log('DELAYED_PRESENTED_FRAMES', await page.evaluate(() => window.__latePresentedFrames))
  await expectPixel(split.getByTestId('split-analysis'), [255, 0, 0, 255])
  await page.waitForTimeout(200)
  await expectPixel(split.getByTestId('split-analysis'), [255, 0, 0, 255])
})

test('Split Viewは通常動画とProResのトリム・速度・逆再生・クリップ境界を実画素で合わせる', async ({
  page,
}, testInfo) => {
  await measure(page)
  await start(page)
  await prepareVideos(page, true)
  const split = await splitView(page)
  const a = split.locator('video[data-track="a"]'),
    b = split.locator('canvas[data-track="b"]')
  const analysis = split.getByTestId('split-analysis')
  await page.evaluate(async () => {
    const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
    useTimelineStore.setState({
      duration: 3.5,
      tracks: useTimelineStore.getState().tracks.map((track) => ({
        ...track,
        clips: track.clips.flatMap((clip) => [
          {
            ...clip,
            endTime: 1.5,
            inPoint: 0.5,
            outPoint: 3.5,
            speed: 2,
            reverse: track.type === 'b',
          },
          {
            ...clip,
            id: `${clip.id}-second`,
            startTime: 2,
            endTime: 3.5,
            inPoint: 0.5,
            outPoint: 3.5,
            speed: 2,
            reverse: false,
          },
        ]),
      })),
    })
  })
  await seek(page, 0.25)
  await expectPixel(a, [255, 0, 0, 255])
  await expectPixel(b, [0, 0, 255, 255])
  await expectPixel(analysis, [255, 0, 255, 255])
  await testInfo.attach('split-native-prores-trim-speed-reverse', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })
  await page.evaluate(async () => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    for (const time of [0.3, 1.1, 0.2, 1.2, 1.1]) usePlaybackStore.getState().seek(time)
  })
  await expectPixel(a, [0, 0, 255, 255])
  await expectPixel(b, [255, 0, 0, 255])
  await expectPixel(analysis, [255, 0, 255, 255])
  await page.evaluate(async () => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    for (const time of [1.2, 0.3, 1.1, 0.4, 0.3]) usePlaybackStore.getState().seek(time)
  })
  await expectPixel(a, [255, 0, 0, 255])
  await expectPixel(b, [0, 0, 255, 255])
  await expectPixel(analysis, [255, 0, 255, 255])
  await seek(page, 1.75)
  await expect(analysis).toHaveAttribute('data-frame-ready', 'false')
  expect(
    await analysis.evaluate((canvas: HTMLCanvasElement) => {
      const gl = canvas.getContext('webgl')!,
        value = new Uint8Array(4)
      gl.readPixels(canvas.width >> 1, canvas.height >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, value)
      return Array.from(value)
    }),
  ).toEqual([0, 0, 0, 255])
  await seek(page, 2.2)
  await expectPixel(a, [255, 0, 0, 255])
  await expectPixel(b, [255, 0, 0, 255])
  await expectPixel(analysis, [0, 0, 0, 255])
  await seek(page, 3.1)
  await expectPixel(a, [0, 0, 255, 255])
  await expectPixel(b, [0, 0, 255, 255])
  await expectPixel(analysis, [0, 0, 0, 255])
  await page.evaluate(async () => {
    const { useProjectStore } = await import('/src/stores/projectStore.ts')
    useProjectStore.getState().setWebGLComparisonSettings({ opacity: 0 })
  })
  await expectPixel(analysis, [0, 0, 255, 255])
  await seek(page, 2.6)
  await page.evaluate(async () => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    usePlaybackStore.getState().setSpeed(0.5)
    usePlaybackStore.getState().play()
  })
  await expectPixel(a, [0, 0, 255, 255])
  await expectPixel(b, [0, 0, 255, 255])
  await page.evaluate(async () => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    usePlaybackStore.getState().pause()
  })
  await expectPixel(analysis, [0, 0, 255, 255])
  // 動画停止中でも意図した点滅表示は動き、閉じると終了する。
  await page.evaluate(async () => {
    const { useProjectStore } = await import('/src/stores/projectStore.ts')
    useProjectStore.getState().setWebGLComparisonSettings({ mode: 'video-flicker' })
  })
  const animated = await counters(page)
  await expect
    .poll(async () => (await counters(page)).split.callbacks)
    .toBeGreaterThan(animated.split.callbacks)
  await page.keyboard.press('Digit1')
  const closed = await counters(page)
  await page.waitForTimeout(500)
  expect((await counters(page)).split).toEqual(closed.split)
  expect(closed.split.pending).toBe(0)
  expect(closed.resources).toBe(0)
  await page.evaluate(async () => {
    const { useProjectStore } = await import('/src/stores/projectStore.ts')
    useProjectStore.getState().setComparisonMode('heatmap')
  })
  await page.getByRole('button', { name: 'absolute', exact: true }).click()
  await seek(page, 0.25)
  await expectPixel(page.getByTestId('difference-heatmap'), [127, 127, 127, 255], 3)
  await seek(page, 3.1)
  await expectPixel(page.getByTestId('difference-heatmap'), [0, 0, 0, 255], 3)
  await seek(page, 1.75)
  await expect(page.getByTestId('difference-heatmap')).toHaveAttribute('data-frame-ready', 'false')
})

test('Heatmapの再利用バッファは透明度と素材交換を正しく反映する', async ({ page }) => {
  await measure(page)
  await start(page)
  await page.evaluate(async () => {
    const { useMediaStore } = await import('/src/stores/mediaStore.ts')
    const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
    const { useProjectStore } = await import('/src/stores/projectStore.ts')
    for (const [side, alpha] of [
      ['a', 1],
      ['b', 0.5],
    ] as const) {
      const canvas = document.createElement('canvas')
      canvas.width = 24
      canvas.height = 12
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = `rgba(0,0,0,${alpha})`
      ctx.fillRect(0, 0, 24, 12)
      const blob = await new Promise<Blob>((resolve) => canvas.toBlob((blob) => resolve(blob!)))
      const media = await useMediaStore
        .getState()
        .addFile(new File([blob], `${side}.png`, { type: 'image/png' }))
      if (!media) throw new Error('検証用画像の取込が取り消されました')
      useTimelineStore.getState().addClip(`track-${side}`, media.id, 0, 10)
    }
    useProjectStore.getState().setComparisonMode('heatmap')
  })
  await page.getByRole('button', { name: 'absolute', exact: true }).click()
  const canvas = page.getByTestId('difference-heatmap')
  await expectPixel(canvas, [32, 32, 32, 255], 0)
  const initial = await counters(page)
  expect(initial.allocatedCanvases).toBe(2)
  // 同じ半透明入力を何度描いても濃くならない。
  for (const width of [850, 920, 880, 900]) {
    await page.setViewportSize({ width, height: 650 })
    await expectPixel(canvas, [32, 32, 32, 255], 0)
  }
  await page.getByRole('button', { name: 'threshold', exact: true }).click()
  await expectPixel(canvas, [255, 0, 0, 255], 0)
  await page.evaluate(async () => {
    const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
    const a = useTimelineStore.getState().tracks.find((track) => track.type === 'a')!.clips[0]
    useTimelineStore.setState({
      tracks: useTimelineStore
        .getState()
        .tracks.map((track) =>
          track.type === 'b'
            ? { ...track, clips: track.clips.map((clip) => ({ ...clip, mediaId: a.mediaId })) }
            : track,
        ),
    })
  })
  await expectPixel(canvas, [0, 0, 0, 255], 0)
  expect((await counters(page)).canvases).toBe(initial.canvases)
})

test('フレーム通知APIがない環境でも比較プレビューを保ち、差分矩形の対応条件を維持する', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(HTMLVideoElement.prototype, 'requestVideoFrameCallback', {
      configurable: true,
      value: undefined,
    })
    Object.defineProperty(HTMLVideoElement.prototype, 'cancelVideoFrameCallback', {
      configurable: true,
      value: undefined,
    })
  })
  await measure(page)
  await start(page)
  await prepareVideos(page, false)
  const split = await splitView(page)
  await page.evaluate(async () => {
    const { useProjectStore } = await import('/src/stores/projectStore.ts')
    useProjectStore.getState().setWebGLComparisonSettings({ opacity: 0 })
  })
  for (const [time, expected] of [
    [0.5, [255, 0, 0, 255]],
    [2.5, [0, 0, 255, 255]],
  ] as const) {
    await seek(page, time)
    await expectPixel(split.locator('video[data-track="a"]'), [...expected])
    await expectPixel(split.locator('video[data-track="b"]'), [...expected])
    await expectPixel(split.getByTestId('split-analysis'), [...expected])
  }
  // 実際のpauseが生成した、フレーム境界に丸められていない停止時刻を再現する。
  await page.evaluate(async () => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    usePlaybackStore.setState({
      currentTime: 2.032539999999106,
      seekRevision: usePlaybackStore.getState().seekRevision + 1,
    })
  })
  await expectPixel(split.getByTestId('split-analysis'), [0, 0, 255, 255])
  const settled = await counters(page)
  await page.waitForTimeout(500)
  expect((await counters(page)).nativeSeeks).toBe(settled.nativeSeeks)
  await seek(page, 1.8)
  await expectPixel(split.getByTestId('split-analysis'), [255, 0, 0, 255])
  await page.evaluate(async () => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    usePlaybackStore.getState().play()
  })
  await expectPixel(split.getByTestId('split-analysis'), [0, 0, 255, 255])
  await page.evaluate(async () => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    usePlaybackStore.getState().pause()
  })
  await expectPixel(split.getByTestId('split-analysis'), [0, 0, 255, 255])
  await page.getByTitle('Exit Split View').click()
  await page.evaluate(async () => {
    const { useProjectStore } = await import('/src/stores/projectStore.ts')
    useProjectStore.getState().setComparisonMode('heatmap')
  })
  await expect(page.getByTestId('difference-heatmap')).toHaveAttribute('data-frame-ready', 'true')
  await page.getByRole('button', { name: 'absolute', exact: true }).click()
  await expectPixel(page.getByTestId('difference-heatmap'), [0, 0, 0, 255])
  await page.keyboard.press('Digit1')
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { useDifferenceHighlightStore } =
          await import('/src/stores/differenceHighlightStore.ts')
        const state = useDifferenceHighlightStore.getState()
        return { enabled: state.enabled, status: state.runtime.status }
      }),
    )
    .toEqual({ enabled: true, status: 'unavailable' })
  await expect(page.getByTestId('difference-regions-overlay')).toHaveCount(0)
})
