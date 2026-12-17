import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'

import { chromium } from '@playwright/test'
import { preview } from 'vite'

import { startMemorySampling } from './process-memory.mjs'
import { validateKnownComparison } from './timeline-diff-known.mjs'

const [a, b, mode = 'on'] = process.argv.slice(2)
if (!a || !b || !['on', 'off', 'idle'].includes(mode)) {
  throw new Error('Usage: node e2e/diagnostics/timeline-diff-ui.mjs A B [on|off|idle]')
}
const known = process.env.TIMELINE_DIFF_KNOWN === '1'
const sizes = await Promise.all([a, b].map(async (file) => (await stat(file)).size))
if (known && sizes.some((size) => size !== 3_221_225_472)) {
  throw new Error('Known comparison requires both 3 GiB fixtures')
}
const server = await preview({
  preview: { host: '127.0.0.1', port: 4177, strictPort: true, open: false },
})
let browserServer
let browser
let memory
try {
  browserServer = await chromium.launchServer({
    args: ['--mute-audio'],
    executablePath: process.env.BROWSER_EXECUTABLE_PATH,
  })
  browser = await chromium.connect(browserServer.wsEndpoint())
  if (process.env.TIMELINE_DIFF_MEMORY === '1') {
    memory = startMemorySampling(browserServer.process().pid, () => 'comparison-ui', 2000)
  }
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  await page.addInitScript(() => {
    const state = (window.comparisonDiagnostic = {
      loadStart: null,
      firstResult: null,
      finished: null,
      clipIds: null,
      frames: [],
      thumbnails: [],
      seekStart: null,
      requests: {},
    })
    window.Worker = class extends Worker {
      constructor(url, options) {
        super(url, options)
        if (!String(url).includes('timelineDiff.worker')) return
        this.addEventListener('message', ({ data }) => {
          if (data.type === 'progress') {
            state.firstResult ??= performance.now()
            state.frames.push(...data.frames)
          }
          if (data.type === 'finished') state.finished = { ...data, time: performance.now() }
        })
      }
      postMessage(message, transfer) {
        if (message.type === 'analyze' && message.input?.clipsA?.length === 1) {
          state.clipIds = [message.input.clipsA[0].id, message.input.clipsB[0].id]
        }
        super.postMessage(message, transfer ?? [])
      }
    }
    const toDataURL = HTMLCanvasElement.prototype.toDataURL
    HTMLCanvasElement.prototype.toDataURL = function (type, quality) {
      const result = toDataURL.call(this, type, quality)
      if (type === 'image/jpeg' && quality === 0.6 && this.width === 80 && this.height === 45) {
        state.thumbnails.push(performance.now())
      }
      return result
    }
    document.addEventListener(
      'pointerdown',
      (event) => {
        if (!event.target.closest('[data-time-ruler]')) return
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
        if (track === 'a' || track === 'b') state.requests[track] = event.detail.targetTime
      },
      true,
    )
  })
  await page.goto(server.resolvedUrls.local[0])
  if (mode === 'off') await page.getByRole('button', { name: 'Hide filmstrip' }).click()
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
      (target) => {
        const state = window.comparisonDiagnostic
        const videos = ['a', 'b'].map((track) =>
          document.querySelector(`video[data-track="${track}"]`),
        )
        if (
          !videos.every((video, i) => {
            const requested = target === null ? 0 : state.requests[i === 0 ? 'a' : 'b']
            return (
              video &&
              requested !== undefined &&
              (target === null || Math.abs(requested - target) < 1) &&
              !video.seeking &&
              video.readyState >= 2 &&
              Math.abs(video.currentTime - requested) < 0.001
            )
          })
        )
          return null
        return {
          time: performance.now(),
          mediaTimes: videos.map((video) => video.currentTime),
          duration: Math.min(...videos.map((video) => video.duration)),
        }
      },
      time,
      { timeout: 15_000, polling: 'raf' },
    )
    try {
      return await handle.jsonValue()
    } finally {
      await handle.dispose()
    }
  }
  const firstPair = await readPair(null)
  const seeks = []
  const targets = [7, 151, 296, 8, 152, 294, 9, 153, 297, 10]
  for (const position of mode === 'idle' ? [] : targets) {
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
    const pair = await readPair(second)
    seeks.push(
      await page.evaluate(
        ({ pair, second }) => {
          const state = window.comparisonDiagnostic
          return {
            second,
            mediaTimes: pair.mediaTimes,
            ms: pair.time - state.seekStart,
            thumbnailsBefore: state.thumbnails.filter((time) => time < state.seekStart).length,
            thumbnailsDuring: state.thumbnails.filter(
              (time) => time >= state.seekStart && time <= pair.time,
            ).length,
            analysisRunning:
              state.firstResult !== null && (state.finished?.time ?? Infinity) > state.seekStart,
          }
        },
        { pair, second },
      ),
    )
  }
  const playback = mode === 'idle' ? null : await samplePlayback(page)
  await page
    .getByText('Complete', { exact: true })
    .first()
    .waitFor({ timeout: 45 * 60_000 })
  const state = await page.evaluate(() => window.comparisonDiagnostic)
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
  const samples = await memory?.stop()
  const values = samples?.map((sample) => sample.rssBytes).filter(Number.isFinite) ?? []
  const seekTimes = seeks.map((seek) => seek.ms).sort((a, b) => a - b)
  console.log(
    JSON.stringify({
      version: browser.version(),
      mode,
      known,
      sizes,
      seeks,
      playback,
      errors,
      firstPairDecodedMs: firstPair.time - state.loadStart,
      firstResultMs: state.firstResult - state.loadStart,
      finishedMs: state.finished.time - state.loadStart,
      splitIndex: state.finished.splitIndex,
      tailFrames: state.finished.tailFrames,
      fallback: state.finished.fallback,
      seekP95Ms: seekTimes.length ? seekTimes[Math.ceil(seekTimes.length * 0.95) - 1] : null,
      thumbnailCount: state.thumbnails.length,
      lastThumbnailMs: state.thumbnails.length ? state.thumbnails.at(-1) - state.loadStart : null,
      observedMaxRssBytes: values.length ? Math.max(...values) : null,
      memorySamples: values.length,
    }),
  )
  if (errors.length) process.exitCode = 1
} finally {
  await memory?.stop()
  await browser?.close()
  await browserServer?.close()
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
