import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'

import { chromium } from '@playwright/test'
import { preview } from 'vite'

import { startChromiumMemorySampling } from './process-memory.mjs'
import { validateKnownComparison } from './timeline-diff-known.mjs'

const [a, b, mode = 'on'] = process.argv.slice(2)
if (!a || !b || !['on', 'off', 'idle', 'review'].includes(mode)) {
  throw new Error('Usage: node e2e/diagnostics/timeline-diff-ui.mjs A B [on|off|idle|review]')
}
const known = process.env.TIMELINE_DIFF_KNOWN === '1'
const workerOptions = {
  overview: process.env.TIMELINE_DIFF_OVERVIEW !== '0',
  diagnosticThreeWay: process.env.TIMELINE_DIFF_THREE_WAY === '1',
  frequentReadback: process.env.TIMELINE_DIFF_FREQUENT_READBACK === '1',
  profile: process.env.TIMELINE_DIFF_PROFILE === '1',
}
const sizes = await Promise.all([a, b].map(async (file) => (await stat(file)).size))
if (known && sizes.some((size) => size !== 3_221_225_472)) {
  throw new Error('Known comparison requires both 3 GiB fixtures')
}
const server = await preview({
  build: { outDir: process.env.TIMELINE_DIFF_DIST ?? 'dist' },
  preview: { host: '127.0.0.1', port: 4177, strictPort: true, open: false },
})
let browser
let memory
try {
  browser = await chromium.launch({
    args: ['--mute-audio', ...(process.env.TIMELINE_DIFF_GPU === '1' ? ['--enable-gpu'] : [])],
    executablePath: process.env.BROWSER_EXECUTABLE_PATH,
  })
  if (process.env.TIMELINE_DIFF_MEMORY === '1') {
    memory = await startChromiumMemorySampling(browser, () => 'comparison-ui')
  }
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  await page.addInitScript((options) => {
    const state = (window.comparisonDiagnostic = {
      loadStart: null,
      analysisStarted: null,
      firstResult: null,
      firstHighlight: null,
      firstOverviewMark: null,
      firstOverviewHighlight: null,
      overviewSamples: 0,
      firstNotice: [],
      finished: null,
      completionVisible: null,
      clipIds: null,
      frames: [],
      thumbnails: [],
      seekStart: null,
      requests: {},
      presentedFrames: new WeakMap(),
    })
    const watched = new WeakSet()
    const observe = () => {
      for (const [field, selector] of [
        ['firstOverviewMark', '[data-overview-sample]'],
        ['firstOverviewHighlight', '[data-overview-likely="true"]'],
      ]) {
        const marker = document.querySelector(selector)
        if (state[field] === null && marker?.getClientRects().length) {
          state[field] = {
            time: performance.now(),
            sampleTime: Number(marker.dataset.overviewSample),
          }
        }
      }
      if (state.finished && state.completionVisible === null) {
        const spans = document.querySelectorAll('[data-timeline-panel] span')
        if (
          Array.from(spans).some(
            (span) => span.textContent === 'Complete' && span.getClientRects().length,
          )
        ) {
          state.completionVisible = performance.now()
        }
      }
      for (const video of document.querySelectorAll('video[data-track]')) {
        if (watched.has(video)) continue
        watched.add(video)
        const record = (_time, metadata) => {
          state.presentedFrames.set(video, {
            time: performance.now(),
            mediaTime: metadata.mediaTime,
          })
          if (video.isConnected) video.requestVideoFrameCallback(record)
        }
        video.requestVideoFrameCallback(record)
      }
    }
    new MutationObserver(observe).observe(document, {
      childList: true,
      characterData: true,
      subtree: true,
    })
    window.Worker = class extends Worker {
      constructor(url, options) {
        super(url, options)
        if (!String(url).includes('timelineDiff.worker')) return
        this.addEventListener('message', ({ data }) => {
          const now = performance.now()
          if (data.type === 'overview') {
            state.overviewSamples++
            if (data.frame.differenceRate >= 0.02) state.firstNotice[data.index] ??= now
          }
          if (data.type === 'progress') {
            state.firstResult ??= now
            const { startIndex, frames } = data.range ?? {
              startIndex: state.frames.length,
              frames: data.frames,
            }
            frames.forEach((frame, i) => {
              state.frames[startIndex + i] = frame
              if (frame.differenceRate >= 0.02) {
                state.firstNotice[startIndex + i] ??= now
                state.firstHighlight ??= { time: now, sampleTime: frame.sampleTime }
              }
            })
          }
          if (data.type === 'finished') state.finished = { ...data, time: now }
        })
      }
      postMessage(message, transfer) {
        if (message.type === 'analyze' && message.input?.clipsA?.length === 1) {
          state.clipIds = [message.input.clipsA[0].id, message.input.clipsB[0].id]
          state.analysisStarted = performance.now()
          Object.assign(message.input, options)
        }
        super.postMessage(message, transfer ?? [])
      }
    }
    const active = new WeakMap()
    const sourceIds = new WeakMap()
    const drawn = new WeakMap()
    let nextSourceId = 0
    // 抽出は常に1素材ずつ進む。途中でシークに切り替わっても同じ動画の番号を使う。
    const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')
    Object.defineProperty(HTMLMediaElement.prototype, 'src', {
      ...src,
      set(value) {
        if (
          this instanceof HTMLVideoElement &&
          !this.isConnected &&
          this.preload === 'metadata' &&
          this.crossOrigin === 'anonymous' &&
          this.muted
        ) {
          sourceIds.set(this, ++nextSourceId)
        }
        src.set.call(this, value)
      },
    })
    const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime')
    Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
      ...time,
      set(value) {
        if (sourceIds.has(this)) {
          const sample = { source: sourceIds.get(this), requested: value, start: performance.now() }
          active.set(this, sample)
          state.thumbnails.push(sample)
        }
        time.set.call(this, value)
      },
    })
    const drawImage = CanvasRenderingContext2D.prototype.drawImage
    CanvasRenderingContext2D.prototype.drawImage = function (source, ...args) {
      if (this.canvas.width === 80 && this.canvas.height === 45) {
        if (typeof VideoFrame !== 'undefined' && source instanceof VideoFrame) {
          // 順次取得ではシーク要求がない。描画したフレームの時刻を直接読む。
          const sample = {
            source: nextSourceId,
            requested: null,
            actual: source.timestamp / 1e6,
          }
          active.set(source, sample)
          state.thumbnails.push(sample)
        }
        if (active.has(source)) drawn.set(this.canvas, source)
      }
      return drawImage.call(this, source, ...args)
    }
    const toDataURL = HTMLCanvasElement.prototype.toDataURL
    HTMLCanvasElement.prototype.toDataURL = function (type, quality) {
      const result = toDataURL.call(this, type, quality)
      if (type === 'image/jpeg' && quality === 0.6) {
        const source = drawn.get(this)
        const sample = active.get(source)
        if (sample) {
          sample.captured = performance.now()
          if (sample.requested !== null) sample.actual = source.currentTime
        }
      }
      return result
    }
    document.addEventListener(
      'pointerdown',
      (event) => {
        if (
          !event.target.closest(
            '[data-time-ruler],canvas[aria-label^="Read-only A/B difference lane"]',
          )
        )
          return
        state.seekStart = performance.now()
        state.requests = {}
      },
      true,
    )
    document.addEventListener(
      'dualview:video-seek-request',
      (event) => {
        if (state.seekStart === null || !(event.target instanceof HTMLVideoElement)) return
        const track = event.target.dataset.track
        const target = event.detail.targetTime
        if ((track === 'a' || track === 'b') && state.requests[track]?.target !== target) {
          state.requests[track] = { target, time: performance.now() }
        }
      },
      true,
    )
  }, workerOptions)
  await page.goto(server.resolvedUrls.local[0])
  await page.getByRole('tab', { name: 'Side by Side comparison mode' }).click()
  if (mode === 'off') await page.getByRole('button', { name: 'Hide filmstrip' }).click()
  const session = await browser.newBrowserCDPSession()
  const { processInfo: initial } = await session.send('SystemInfo.getProcessInfo')
  const cpuStart = new Map(initial.map(({ id, cpuTime }) => [id, cpuTime]))
  for (const [index, file] of [a, b].entries()) {
    const chooser = page.waitForEvent('filechooser')
    await page
      .getByText(index === 0 ? 'Media A' : 'Media B', { exact: true })
      .last()
      .click()
    if (index === 0) {
      await page.evaluate(() => {
        window.comparisonDiagnostic.loadStart = performance.now()
      })
    }
    await (await chooser).setFiles(resolve(file))
  }

  const readPair = async (time) => {
    const handle = await page.waitForFunction(
      ({ target, known }) => {
        const state = window.comparisonDiagnostic
        const videos = ['a', 'b'].map((track) =>
          document.querySelector(`video[data-track="${track}"]`),
        )
        if (
          !videos.every((video, i) => {
            const request =
              target === null
                ? { target: 0, time: state.loadStart }
                : state.requests[i === 0 ? 'a' : 'b']
            const frame = state.presentedFrames.get(video)
            return (
              video &&
              request &&
              frame &&
              (target === null || Math.abs(request.target - target) < 1) &&
              !video.seeking &&
              video.readyState >= 2 &&
              Math.abs(video.currentTime - request.target) < 0.001 &&
              frame.time >= request.time &&
              (known
                ? Math.abs(frame.mediaTime - Math.floor((request.target + 0.00001) * 30) / 30) <
                  0.001
                : frame.mediaTime <= request.target + 0.001 &&
                  frame.mediaTime >= request.target - 0.101)
            )
          })
        )
          return null
        return {
          time: Math.max(...videos.map((video) => state.presentedFrames.get(video).time)),
          mediaTimes: videos.map((video) => state.presentedFrames.get(video).mediaTime),
          duration: Math.min(...videos.map((video) => video.duration)),
        }
      },
      { target: time, known },
      { timeout: 15_000, polling: 'raf' },
    )
    try {
      return await handle.jsonValue()
    } finally {
      await handle.dispose()
    }
  }
  const firstPair = await readPair(null)
  let tailReview = null
  if (mode === 'review' && known) {
    const lane = page.getByRole('img', { name: /Read-only A\/B difference lane/ })
    const point = await lane.evaluate((canvas) => {
      const viewport = canvas.closest('[data-timeline-scroll]')
      const width = Number.parseFloat(canvas.parentElement.style.width)
      const x = ((152 + 0.5 / 30) * width) / 300
      viewport.scrollLeft = x - viewport.clientWidth / 2
      const bounds = canvas.getBoundingClientRect()
      return {
        x: bounds.left + (width / 300 < 20 ? Math.floor(x) + 0.1 : x),
        y: bounds.top + 27,
      }
    })
    await page.mouse.move(point.x, point.y)
    const ready = await page.waitForFunction(
      () => {
        const lane = document.querySelector('canvas[aria-label^="Read-only A/B difference lane"]')
        if (!/152\.000–152\.033s.*12\.50%/.test(lane?.title ?? '')) return null
        return {
          time: performance.now(),
        }
      },
      null,
      { timeout: 180_000 },
    )
    const observed = await ready.jsonValue()
    await ready.dispose()
    await page.mouse.click(point.x, point.y)
    const pair = await readPair(152)
    const diagnosis = await page.evaluate(() => window.comparisonDiagnostic)
    tailReview = {
      selectableMs: observed.time - diagnosis.analysisStarted,
      presentedAfterClickMs: pair.time - diagnosis.seekStart,
      mediaTimes: pair.mediaTimes,
    }
    if (pair.mediaTimes.some((time) => Math.abs(time - 152) > 0.001)) {
      throw new Error('The selected interval did not present the known changed frame')
    }
  }
  const seeks = []
  const targets = [7, 151, 296, 8, 152, 294, 9, 153, 297, 10]
  for (const position of mode === 'idle' || mode === 'review' ? [] : targets) {
    const second = (position * firstPair.duration) / 300
    const point = await page.locator('[data-time-ruler]').evaluate((ruler, position) => {
      const viewport = ruler.closest('[data-timeline-scroll]')
      const content = ruler.parentElement
      const targetX = (Number.parseFloat(content.style.width) * position) / 300
      viewport.scrollLeft = targetX - viewport.clientWidth / 2
      const bounds = ruler.getBoundingClientRect()
      return { x: bounds.left + targetX, y: bounds.top + bounds.height / 2 }
    }, position)
    await page.mouse.click(point.x, point.y)
    const pair = await readPair(second).catch(async (error) => {
      const observed = await page.evaluate(() => {
        const state = window.comparisonDiagnostic
        return [...document.querySelectorAll('video[data-track]')].map((video) => ({
          track: video.dataset.track,
          request: state.requests[video.dataset.track],
          frame: state.presentedFrames.get(video),
          currentTime: video.currentTime,
        }))
      })
      throw new Error(`Seek to ${second} did not settle: ${JSON.stringify(observed)}`, {
        cause: error,
      })
    })
    seeks.push(
      await page.evaluate(
        ({ pair, second }) => {
          const state = window.comparisonDiagnostic
          return {
            second,
            mediaTimes: pair.mediaTimes,
            ms: pair.time - state.seekStart,
            thumbnailsBefore: state.thumbnails.filter(({ captured }) => captured < state.seekStart)
              .length,
            thumbnailSeeksOverlapping: state.thumbnails.filter(
              ({ start, captured }) =>
                start <= pair.time && (captured ?? Infinity) >= state.seekStart,
            ).length,
            analysisRunning:
              state.analysisStarted !== null &&
              state.analysisStarted <= state.seekStart &&
              (state.finished?.time ?? Infinity) > state.seekStart,
          }
        },
        { pair, second },
      ),
    )
  }
  const playback = mode === 'idle' || mode === 'review' ? null : await samplePlayback(page)
  const complete = await page.waitForFunction(
    () => window.comparisonDiagnostic.completionVisible,
    null,
    { timeout: 45 * 60_000 },
  )
  await complete.dispose()
  // 測定中に起動したプロセスも含め、終了時に残っているプロセスごとの差を足す。
  const { processInfo } = await session.send('SystemInfo.getProcessInfo')
  await session.detach()
  const browserCpuSeconds = processInfo.reduce(
    (sum, { id, cpuTime }) => sum + cpuTime - (cpuStart.get(id) ?? 0),
    0,
  )
  const state = await page.evaluate(() => window.comparisonDiagnostic)
  // 連続した差分を確定結果でまとめ、候補と確定のうち最も早い通知を採る。
  const changes = []
  for (const [index, frame] of state.frames.entries()) {
    if ((frame?.differenceRate ?? 0) < 0.02) continue
    const firstNoticeMs = state.firstNotice[index] - state.loadStart
    if (state.frames[index - 1]?.differenceRate >= 0.02) {
      const change = changes.at(-1)
      change.endTime = frame.endTime
      change.firstNoticeMs = Math.min(change.firstNoticeMs, firstNoticeMs)
    } else {
      changes.push({ startTime: frame.startTime, endTime: frame.endTime, firstNoticeMs })
    }
  }
  const errors = known
    ? validateKnownComparison(
        state.frames.map((frame) => ({
          ...frame,
          clipAId: frame.clipAId === state.clipIds?.[0] ? 'a' : frame.clipAId,
          clipBId: frame.clipBId === state.clipIds?.[1] ? 'b' : frame.clipBId,
        })),
      )
    : state.frames.some(({ status }) => status === 'compared') &&
        !state.frames.some(({ status }) => status === 'error' || status === 'unsupported')
      ? []
      : ['Incomplete comparison']
  if (
    workerOptions.diagnosticThreeWay &&
    (state.finished.secondSplitIndex === undefined || state.finished.fallback)
  ) {
    errors.push('Three-way path did not complete')
  }
  let captured = state.thumbnails.filter((sample) => sample.captured !== undefined)
  if (known) {
    const expected = mode === 'off' ? 0 : 120
    if (captured.length < expected) {
      const thumbnails = await page.waitForFunction(
        (count) => {
          const captured = window.comparisonDiagnostic.thumbnails.filter(
            (sample) => sample.captured !== undefined,
          )
          return captured.length >= count ? captured : null
        },
        expected,
        { timeout: 120_000 },
      )
      captured = await thumbnails.jsonValue()
      await thumbnails.dispose()
    }
    if (
      captured.length !== expected ||
      captured.some(
        ({ source, requested, actual }, i) =>
          source !== 1 + Math.floor(i / 60) ||
          (requested !== null && requested !== i % 60) ||
          Math.abs(actual - (i % 60)) > 0.001,
      )
    )
      errors.push('Incomplete or incorrect filmstrip')
  }
  const samples = await memory?.stop()
  const values = samples?.map((sample) => sample.rssBytes).filter(Number.isFinite) ?? []
  const seekTimes = seeks.map((seek) => seek.ms).sort((a, b) => a - b)
  const sinceAnalysisStarted = (sample) =>
    sample ? { ms: sample.time - state.analysisStarted, sampleTime: sample.sampleTime } : null
  console.log(
    JSON.stringify({
      version: browser.version(),
      mode,
      known,
      sizes,
      seeks,
      playback,
      tailReview,
      errors,
      ...workerOptions,
      firstPairPresentedMs: firstPair.time - state.loadStart,
      firstResultMs: state.firstResult - state.loadStart,
      firstOverviewMark: sinceAnalysisStarted(state.firstOverviewMark),
      firstOverviewHighlight: sinceAnalysisStarted(state.firstOverviewHighlight),
      firstHighlight: sinceAnalysisStarted(state.firstHighlight),
      overviewSamples: state.overviewSamples,
      changes,
      browserCpuSeconds,
      overviewMs: state.finished.overviewMs,
      analysisMs: state.finished.time - state.analysisStarted,
      workerFinishedMs: state.finished.time - state.loadStart,
      completionVisibleMs: state.completionVisible - state.loadStart,
      splitIndex: state.finished.splitIndex,
      secondSplitIndex: state.finished.secondSplitIndex,
      workerProfiles: state.finished.profile,
      tailFrames: state.finished.tailFrames,
      fallback: state.finished.fallback,
      seekP95Ms: seekTimes.length ? seekTimes[Math.ceil(seekTimes.length * 0.95) - 1] : null,
      thumbnailCount: captured.length,
      thumbnailTimes: captured.map(({ source, requested, actual }) => ({
        source,
        requested,
        actual,
      })),
      lastThumbnailMs: captured.length ? captured.at(-1).captured - state.loadStart : null,
      observedMaxRssBytes: values.length ? Math.max(...values) : null,
      memorySamples: values.length,
    }),
  )
  if (errors.length) process.exitCode = 1
} finally {
  await memory?.stop()
  await browser?.close()
  await server.close()
}

async function samplePlayback(page) {
  const quality = () =>
    page.locator('video[data-track]').evaluateAll((videos) =>
      videos.map((video) => {
        const { totalVideoFrames, droppedVideoFrames } = video.getVideoPlaybackQuality()
        return {
          track: video.dataset.track,
          totalVideoFrames,
          droppedVideoFrames,
          mediaTime: video.currentTime,
        }
      }),
    )
  const play = page.getByTitle('Play/Pause (Space)', { exact: true })
  await play.click()
  const start = await quality()
  await page.waitForTimeout(2000)
  const end = await quality()
  await play.click()
  return { start, end }
}
