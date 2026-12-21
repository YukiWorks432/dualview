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
const prefixCount = Number(process.env.TIMELINE_DIFF_RESUME ?? '0')
if (
  !Number.isSafeInteger(prefixCount) ||
  prefixCount < 0 ||
  (prefixCount > 0 && (!reference || prefixCount >= reference.length))
) {
  throw new Error('Resume requires a baseline JSON and a nonempty remaining range')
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
const savedTailSpec = process.env.TIMELINE_DIFF_SAVED_TAIL
let savedTail
if (savedTailSpec) {
  const [startIndex, length] = savedTailSpec.split(':').map(Number)
  if (
    !prefixCount ||
    !reference ||
    !Number.isSafeInteger(startIndex) ||
    !Number.isSafeInteger(length) ||
    length <= 0 ||
    startIndex < prefixCount ||
    startIndex + length > reference.length
  ) {
    throw new Error('TIMELINE_DIFF_SAVED_TAIL requires start:length in the reference result')
  }
  savedTail = {
    startIndex,
    frames: reference.slice(startIndex, startIndex + length).map((frame) => {
      if (!frame.histogram) return frame
      return {
        ...frame,
        histogram: { ...frame.histogram, counts: Uint32Array.from(frame.histogram.counts) },
      }
    }),
  }
}
const profile = process.env.TIMELINE_DIFF_PROFILE === '1'
const memoryEnabled = process.env.TIMELINE_DIFF_MEMORY === '1'
const diagnosticThreeWay = process.env.TIMELINE_DIFF_THREE_WAY === '1'
const diagnosticWholeRangeSplit = process.env.TIMELINE_DIFF_WHOLE_RANGE_SPLIT === '1'
const frequentReadback = process.env.TIMELINE_DIFF_FREQUENT_READBACK === '1'
const parallel = process.env.VITE_PARALLEL_TIMELINE_DIFF !== '0'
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
    args: ['--mute-audio'],
  })
  if (memoryEnabled) memory = await startChromiumMemorySampling(browser, () => 'comparison')
  const page = await browser.newPage()
  await page.route('**/benchmark.html', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<input type="file" multiple>' }),
  )
  await page.goto(new URL('benchmark.html', server.resolvedUrls.local[0]).href)
  await page.locator('input').setInputFiles([resolve(fileA), resolve(fileB)])
  const result = await page.evaluate(
    async ({
      duration,
      offsets,
      resolution,
      parallel,
      separateScale,
      workerPath,
      production,
      profile,
      diagnosticThreeWay,
      diagnosticWholeRangeSplit,
      frequentReadback,
      readback,
      readbackBatchSize,
      prefix,
      savedTail,
      referenceCount,
    }) => {
      const files = [...document.querySelector('input').files]
      const sources = files.map((file, index) => ({
        file,
        id: index === 0 ? 'a' : 'b',
        type: 'video',
        hasAlpha: false,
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
        separateScale,
        profile,
        diagnosticThreeWay,
        balanceResume: !diagnosticWholeRangeSplit,
        frequentReadback,
        readback,
        readbackBatchSize,
        previewTail: true,
        duration,
        clipsA: [a],
        clipsB: [b],
        sources,
        colorThreshold: 0.1,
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
        resume: prefix.length
          ? { intervals: prefix, totalFrames: referenceCount, savedTail }
          : undefined,
      }
      let start = performance.now()
      const worker = new Worker(url, { type: 'module' })
      return new Promise((resolve, reject) => {
        const frames = []
        let firstResultMs
        let firstTailHighlightMs
        worker.onerror = (error) => reject(new Error(error.message))
        worker.onmessage = ({ data }) => {
          if (data.type === 'ready') {
            start = performance.now()
            worker.postMessage(request)
          } else if (data.type === 'progress') {
            firstResultMs ??= performance.now() - start
            if (prefix.length + frames.length + data.frames.length !== data.completedFrames) {
              reject(new Error('Non-contiguous progress'))
              return
            }
            if (
              firstTailHighlightMs === undefined &&
              data.frames.some(
                (frame) =>
                  frame.startTime >= duration / (diagnosticThreeWay ? 3 : 2) &&
                  frame.differenceRate >= 0.02,
              )
            )
              firstTailHighlightMs = performance.now() - start
            frames.push(...data.frames)
          } else if (data.type === 'preview') {
            if (
              firstTailHighlightMs === undefined &&
              data.range?.frames.some((frame) => frame.differenceRate >= 0.02)
            )
              firstTailHighlightMs = performance.now() - start
          } else if (data.status === 'complete') {
            resolve({
              ms: performance.now() - start,
              firstResultMs,
              firstTailHighlightMs,
              readback,
              readbackBatchSize,
              frames,
              separateScale,
              splitIndex: data.splitIndex,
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
      separateScale,
      profile,
      diagnosticThreeWay,
      diagnosticWholeRangeSplit,
      frequentReadback,
      readback,
      readbackBatchSize,
      prefix:
        reference
          ?.slice(0, prefixCount)
          .map(({ startTime, endTime }) => ({ startTime, endTime })) ?? [],
      referenceCount: reference?.length,
      savedTail,
    },
  )
  const { frames: measured, ...counts } = result
  const frames = [...(reference?.slice(0, prefixCount) ?? []), ...measured]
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
    !prefixCount &&
    (counts.fallback ||
      counts.splitIndex !== (diagnosticThreeWay ? 3000 : 4500) ||
      (diagnosticThreeWay && counts.secondSplitIndex !== 6000) ||
      counts.tailFrames !== (diagnosticThreeWay ? 6000 : 4500))
      ? ['Expected parallel path did not complete']
      : []),
    ...(savedTail && savedTail.frames.length !== counts.reusedFrames
      ? ['Expected saved tail was not reused']
      : []),
    ...(known && !parallel && counts.tailFrames !== 0
      ? ['Unexpected tail frames in serial run']
      : []),
  ]
  const samples = await memory?.stop()
  const readings = samples?.map((s) => s.rssBytes).filter(Number.isFinite)
  if (process.env.TIMELINE_DIFF_FRAMES)
    await writeFile(
      process.env.TIMELINE_DIFF_FRAMES,
      JSON.stringify(frames, (_, value) =>
        value instanceof Uint32Array ? Array.from(value) : value,
      ),
      { flag: 'wx' },
    )
  const statuses = {}
  for (const { status } of frames) statuses[status] = (statuses[status] ?? 0) + 1
  console.log(
    JSON.stringify({
      chromium: browser.version(),
      production,
      duration,
      offsets,
      resolution,
      sizes,
      host: { os: release(), cpu: cpus()[0]?.model, cores: cpus().length, memoryBytes: totalmem() },
      prefixCount,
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
