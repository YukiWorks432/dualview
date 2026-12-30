// ローカル素材をFileのまま渡し、UI描画やサムネイル抽出を含めずにWorkerを測定する。
import { createHash } from 'node:crypto'
import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { cpus, release, totalmem } from 'node:os'
import { resolve } from 'node:path'

import { chromium } from '@playwright/test'
import { createServer, preview } from 'vite'

import { startChromiumMemorySampling } from './process-memory.mjs'
import { validateKnownComparison } from './timeline-diff-known.mjs'

const [fileA, fileB, seconds = '10', startA = '0', startB = startA, resolution = 'standard'] =
  process.argv.slice(2)
const duration = Number(seconds)
const offsets = [Number(startA), Number(startB)]
if (
  !fileA ||
  !fileB ||
  !Number.isFinite(duration) ||
  duration <= 0 ||
  offsets.some((time) => !Number.isFinite(time) || time < 0) ||
  !['standard', 'detailed'].includes(resolution)
) {
  throw new Error(
    'Usage: node e2e/diagnostics/timeline-diff.mjs A B [seconds [inA [inB [standard|detailed]]]]',
  )
}

const production = process.env.TIMELINE_DIFF_BUILD === '1'
const sizes = await Promise.all([fileA, fileB].map(async (file) => (await stat(file)).size))
const known = process.env.TIMELINE_DIFF_KNOWN === '1'
const reference = process.env.TIMELINE_DIFF_REFERENCE
  ? JSON.parse(await readFile(process.env.TIMELINE_DIFF_REFERENCE, 'utf8'))
  : null
const resumeSpec = process.env.TIMELINE_DIFF_RESUME
const retainedRanges = []
let retainedCount = 0
if (resumeSpec) {
  let precedingEnd = 0
  for (const range of resumeSpec.split(',')) {
    const [startIndex, count] = range.includes(':')
      ? range.split(':').map(Number)
      : [0, Number(range)]
    if (
      !reference ||
      !Number.isSafeInteger(startIndex) ||
      !Number.isSafeInteger(count) ||
      startIndex < precedingEnd ||
      count <= 0 ||
      startIndex + count > reference.length ||
      range.split(':').length > 2
    )
      throw new Error('TIMELINE_DIFF_RESUME requires start:length ranges in reference order')
    precedingEnd = startIndex + count
    retainedCount += count
    retainedRanges.push({ startIndex, endIndex: precedingEnd })
  }
  if (retainedCount >= reference.length) throw new Error('Resume requires an unprocessed interval')
}
if (
  known &&
  (duration !== 300 ||
    offsets.some(Boolean) ||
    resolution !== 'standard' ||
    sizes.some((size) => size !== 3_221_225_472))
) {
  throw new Error(
    'Known comparison requires both 300-second, 3 GiB fixtures at standard resolution',
  )
}
const profile = process.env.TIMELINE_DIFF_PROFILE === '1'
const traceFile = process.env.TIMELINE_DIFF_TRACE
const hasAlpha = process.env.TIMELINE_DIFF_ALPHA === '1'
const memoryEnabled = process.env.TIMELINE_DIFF_MEMORY === '1'
const diagnosticThreeWay = process.env.TIMELINE_DIFF_THREE_WAY === '1'
const diagnosticWholeRangeSplit = process.env.TIMELINE_DIFF_WHOLE_RANGE_SPLIT === '1'
const frequentReadback = process.env.TIMELINE_DIFF_FREQUENT_READBACK === '1'
const parallel = process.env.VITE_PARALLEL_TIMELINE_DIFF !== '0'
const priorityTime =
  process.env.TIMELINE_DIFF_PRIORITY === undefined
    ? undefined
    : Number(process.env.TIMELINE_DIFF_PRIORITY)
const observedTime =
  priorityTime ??
  (process.env.TIMELINE_DIFF_OBSERVE === undefined
    ? undefined
    : Number(process.env.TIMELINE_DIFF_OBSERVE))
if (
  observedTime !== undefined &&
  (!Number.isFinite(observedTime) || observedTime < 0 || observedTime >= duration)
) {
  throw new Error('The priority or observation time must be inside the comparison')
}
const separateScale = process.env.SEPARATE_SCALE !== '0'
const readbackMode = process.env.TIMELINE_DIFF_READBACK
if (readbackMode && !['individual', 'paired', 'packed', 'batched'].includes(readbackMode))
  throw new Error('TIMELINE_DIFF_READBACK must be individual, paired, packed, or batched')
const readback = readbackMode === 'batched' ? undefined : readbackMode
const readbackBatchSize =
  readbackMode === 'batched' ? Number(process.env.TIMELINE_DIFF_BATCH_SIZE ?? 8) : undefined
if (
  readbackBatchSize !== undefined &&
  (!Number.isInteger(readbackBatchSize) || readbackBatchSize < 2)
)
  throw new Error('TIMELINE_DIFF_BATCH_SIZE must be an integer of at least 2')
const build = { outDir: process.env.TIMELINE_DIFF_DIST ?? 'dist' }
const options = { host: '127.0.0.1', port: 4178, open: false }
let workerPath = '/src/lib/media/timelineDiff.worker.ts'
if (production) {
  const assets = await readdir(resolve(build.outDir, 'assets'))
  const entries = assets.filter((name) => /^timelineDiff\.worker-.*\.js$/.test(name))
  if (entries.length !== 1) throw new Error('Build the application with pnpm build first.')
  workerPath = '/assets/' + entries[0]
}
const server = production
  ? await preview({ build, preview: options })
  : await createServer({ server: options })
let browser
let memory
try {
  if (!production) await server.listen()
  browser = await chromium.launch({
    executablePath: process.env.BROWSER_EXECUTABLE_PATH,
    args: ['--mute-audio', ...(process.env.TIMELINE_DIFF_GPU === '1' ? ['--enable-gpu'] : [])],
  })
  if (memoryEnabled) memory = await startChromiumMemorySampling(browser, () => 'comparison')
  const page = await browser.newPage()
  await page.route('**/benchmark.html', (route) =>
    route.fulfill({
      contentType: 'text/html',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      body: '<input type="file" multiple>',
    }),
  )
  await page.goto(new URL('benchmark.html', server.resolvedUrls.local[0]).href)
  await page.locator('input').setInputFiles([resolve(fileA), resolve(fileB)])
  const result = await page.evaluate(
    async ({
      duration,
      offsets,
      resolution,
      parallel,
      priorityTime,
      observedTime,
      separateScale,
      workerPath,
      production,
      profile,
      diagnosticThreeWay,
      diagnosticWholeRangeSplit,
      frequentReadback,
      readback,
      readbackBatchSize,
      retained,
      referenceCount,
      overview,
      thumbnails,
      hasAlpha,
      trace,
    }) => {
      const files = [...document.querySelector('input').files]
      const sources = files.map((file, index) => ({
        file,
        id: index === 0 ? 'a' : 'b',
        type: 'video',
        hasAlpha,
      }))
      const [a, b] = sources.map(({ id }, index) => ({
        id,
        trackId: 'track-' + id,
        mediaId: id,
        startTime: 0,
        endTime: duration,
        inPoint: offsets[index],
        outPoint: offsets[index] + duration,
        speed: 1,
        reverse: false,
      }))
      const input = {
        parallel,
        overview,
        separateScale,
        profile,
        diagnosticThreeWay,
        balanceResume: !diagnosticWholeRangeSplit,
        frequentReadback,
        readback,
        readbackBatchSize,
        duration,
        clipsA: [a],
        clipsB: [b],
        sources,
        colorThreshold: 0.1,
        thumbnailAreaThreshold: thumbnails ? 0.02 : undefined,
        resolution,
      }
      const moduleUrl = new URL(workerPath, location.href)
      const instrumented = new Blob(
        [
          `
      const counts = { configure: 0, decode: 0, getImageData: 0 }
      function count(prototype, key) {
        const original = prototype[key]
        prototype[key] = function (...args) {
          counts[key]++
          return original.apply(this, args)
        }
      }
      count(VideoDecoder.prototype, 'configure')
      count(VideoDecoder.prototype, 'decode')
      count(OffscreenCanvasRenderingContext2D.prototype, 'getImageData')
      const post = self.postMessage.bind(self)
      const tails = new Map()
      self.Worker = class extends Worker {
        constructor(...args) {
          super(...args)
          this.addEventListener('message', ({ data }) => {
            if (data.counts) tails.set(this, data.counts)
          })
        }
      }
      self.postMessage = message => {
        const total = { workers: 1, ...counts }
        for (const tail of tails.values()) {
          for (const key of Object.keys(total)) total[key] += tail[key]
        }
        post({ ...message, counts: total })
      }
      import '${moduleUrl.href}'
      post({ type: 'ready' })
    `,
        ],
        { type: 'text/javascript' },
      )
      // 製品版では親Workerの読み込みも含め、APIの呼び出し回数は計測しない。
      const url = production ? moduleUrl : URL.createObjectURL(instrumented)
      const request = {
        type: 'analyze',
        jobId: 'bench',
        input,
        resume: retained.length
          ? {
              totalFrames: referenceCount,
              ranges: retained.map(({ startIndex, frames }) => ({
                startIndex,
                intervals: frames.map(({ startTime, endTime }) => ({ startTime, endTime })),
              })),
            }
          : undefined,
      }
      let start = performance.now()
      const worker = new Worker(url, { type: 'module' })
      return new Promise((resolve, reject) => {
        const frames = []
        for (const { startIndex, frames: previous } of retained) {
          previous.forEach((frame, i) => {
            frames[startIndex + i] = frame
          })
        }
        const events = []
        let firstResultMs
        let firstTailHighlightMs
        let firstOverviewHighlight
        let overviewThumbnails = 0
        const overviewSampleTimes = []
        const overviewHighlightTimes = []
        let priorityResultMs
        let priorityScannedBefore
        worker.onerror = (error) => reject(new Error(error.message))
        worker.onmessage = ({ data }) => {
          if (data.type === 'ready') {
            start = performance.now()
            worker.postMessage(request)
          } else if (data.type === 'overview') {
            if (trace)
              events.push({
                ms: performance.now() - start,
                index: data.index,
                sampleTime: data.frame.sampleTime,
                differenceRate: data.frame.differenceRate,
                histogram: data.frame.histogram,
              })
            overviewThumbnails += data.thumbnails?.entries.length ?? 0
            overviewSampleTimes.push(data.frame.sampleTime)
            if (data.frame.differenceRate >= 0.02) {
              overviewHighlightTimes.push(data.frame.sampleTime)
              firstOverviewHighlight ??= {
                ms: performance.now() - start,
                sampleTime: data.frame.sampleTime,
              }
            }
          } else if (data.type === 'progress') {
            if (firstResultMs === undefined) {
              firstResultMs = performance.now() - start
              if (priorityTime !== undefined) {
                worker.postMessage({
                  type: 'priority',
                  jobId: 'bench',
                  priority: { time: priorityTime },
                })
              }
            }
            const { startIndex, frames: batch } = data.range
            if (trace)
              events.push({ ms: performance.now() - start, startIndex, count: batch.length })
            for (const [offset, frame] of batch.entries()) {
              const index = startIndex + offset
              if (frames[index]) {
                reject(new Error('Repeated result at interval ' + index))
                return
              }
              frames[index] = frame
              if (
                observedTime !== undefined &&
                frame.startTime <= observedTime &&
                observedTime < frame.endTime
              ) {
                priorityResultMs = performance.now() - start
                priorityScannedBefore = frames.slice(0, index).filter(Boolean).length
              }
            }
            if (
              firstTailHighlightMs === undefined &&
              batch.some(
                (frame) =>
                  frame.startTime >= duration / (diagnosticThreeWay ? 3 : 2) &&
                  frame.differenceRate >= 0.02,
              )
            )
              firstTailHighlightMs = performance.now() - start
          } else if (data.status === 'complete') {
            if (
              frames.flat().length !== frames.length ||
              (referenceCount && frames.length !== referenceCount)
            ) {
              reject(new Error('Missing interval results'))
              return
            }
            resolve({
              ms: performance.now() - start,
              events,
              isolated: crossOriginIsolated,
              firstResultMs,
              firstTailHighlightMs,
              firstOverviewHighlight,
              overviewSamples: overviewSampleTimes.length,
              overviewThumbnails,
              overviewSampleTimes,
              overviewHighlightTimes,
              overviewMs: data.overviewMs,
              priorityResultMs,
              priorityScannedBefore,
              readback,
              readbackBatchSize,
              frames,
              separateScale,
              splitIndex: data.splitIndex,
              priorityStartIndex: data.priorityStartIndex,
              secondSplitIndex: data.secondSplitIndex,
              profile: data.profile,
              tailFrames: data.tailFrames,
              reusedFrames: data.reusedFrames,
              fallback: data.fallback,
              ...data.counts,
            })
          } else {
            reject(new Error(data.message))
          }
        }
        if (production) worker.postMessage(request)
      })
    },
    {
      production,
      workerPath,
      duration,
      offsets,
      resolution,
      parallel,
      priorityTime,
      observedTime,
      separateScale,
      profile,
      diagnosticThreeWay,
      diagnosticWholeRangeSplit,
      frequentReadback,
      readback,
      readbackBatchSize,
      retained: retainedRanges.map(({ startIndex, endIndex }) => ({
        startIndex,
        frames: reference.slice(startIndex, endIndex),
      })),
      referenceCount: reference?.length,
      overview: process.env.TIMELINE_DIFF_OVERVIEW !== '0',
      thumbnails: process.env.TIMELINE_DIFF_THUMBNAILS === '1',
      hasAlpha,
      trace: Boolean(traceFile),
    },
  )
  const { frames, events, ...counts } = result
  const withHistograms = (entries) =>
    JSON.stringify(entries, (_, value) =>
      value instanceof Uint32Array ? Array.from(value) : value,
    )
  if (traceFile) await writeFile(traceFile, withHistograms(events), { flag: 'wx' })
  const encodeScores = (scores) =>
    JSON.stringify(scores, (key, value) => (key === 'histogram' ? undefined : value))
  const json = encodeScores(frames)
  const verification = [
    ...(known ? validateKnownComparison(frames) : []),
    ...(reference && encodeScores(reference) !== json
      ? ['Result differs from supplied baseline']
      : []),
    ...(diagnosticThreeWay && (counts.secondSplitIndex === undefined || counts.fallback)
      ? ['Three-way path did not complete']
      : []),
    ...(known &&
    parallel &&
    !retainedCount &&
    priorityTime === undefined &&
    (counts.fallback ||
      counts.splitIndex !== (diagnosticThreeWay ? 3000 : 4500) ||
      (diagnosticThreeWay && counts.secondSplitIndex !== 6000) ||
      counts.tailFrames !== (diagnosticThreeWay ? 6000 : 4500))
      ? ['Expected parallel path did not complete']
      : []),
    ...(known &&
    parallel &&
    priorityTime !== undefined &&
    !retainedCount &&
    (counts.fallback || counts.priorityStartIndex !== Math.floor(priorityTime / 5) * 150)
      ? ['Expected priority path did not complete']
      : []),
    ...(retainedCount && retainedCount !== counts.reusedFrames
      ? ['Expected retained ranges were not reused']
      : []),
    ...(known && !parallel && counts.tailFrames !== 0
      ? ['Unexpected tail frames in serial run']
      : []),
  ]
  const samples = await memory?.stop()
  const readings = samples?.map((s) => s.rssBytes).filter(Number.isFinite)
  if (process.env.TIMELINE_DIFF_FRAMES)
    await writeFile(process.env.TIMELINE_DIFF_FRAMES, withHistograms(frames), { flag: 'wx' })
  const statuses = {}
  for (const { status } of frames) statuses[status] = (statuses[status] ?? 0) + 1
  console.log(
    JSON.stringify({
      chromium: browser.version(),
      hasAlpha,
      production,
      duration,
      offsets,
      resolution,
      sizes,
      host: { os: release(), cpu: cpus()[0]?.model, cores: cpus().length, memoryBytes: totalmem() },
      retainedRanges,
      priorityTime,
      observedTime,
      diagnosticThreeWay,
      diagnosticWholeRangeSplit,
      frequentReadback,
      observedMaxRssBytes: readings?.length ? Math.max(...readings) : null,
      memorySamples: readings?.length ?? 0,
      memoryErrors: (samples?.length ?? 0) - (readings?.length ?? 0),
      ...counts,
      verification,
      statuses,
      highlighted: frames.filter((frame) => frame.differenceRate >= 0.02).length,
      sha256: createHash('sha256').update(json).digest('hex'),
    }),
  )
  if (verification.length || !statuses.compared || statuses.error || statuses.unsupported)
    process.exitCode = 1
} finally {
  await memory?.stop()
  await browser?.close()
  await server.close()
}
