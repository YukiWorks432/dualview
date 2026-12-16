// ローカル素材をFileのまま渡し、UI描画やサムネイル抽出を含めずにWorkerを測定する。
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'

import { chromium } from '@playwright/test'
import { createServer } from 'vite'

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

const server = await createServer({ server: { host: '127.0.0.1', port: 4178, open: false } })
let browser
try {
  await server.listen()
  browser = await chromium.launch()
  const page = await browser.newPage()
  await page.route('**/benchmark.html', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<input type="file" multiple>' }),
  )
  await page.goto(new URL('benchmark.html', server.resolvedUrls.local[0]).href)
  await page.locator('input').setInputFiles([resolve(fileA), resolve(fileB)])
  const result = await page.evaluate(
    async ({ duration, offsets, resolution, parallel }) => {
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
        duration,
        clipsA: [a],
        clipsB: [b],
        sources,
        colorThreshold: 0.1,
        resolution,
      }
      const moduleUrl = new URL('/src/lib/media/timelineDiff.worker.ts', location.href)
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
      let tail
      self.Worker = class extends Worker {
        constructor(...args) {
          super(...args)
          this.addEventListener('message', ({ data }) => {
            if (data.counts) tail = data.counts
          })
        }
      }
      self.postMessage = message => post({ ...message, counts: {
        workers: tail ? 2 : 1,
        configure: counts.configure + (tail?.configure ?? 0),
        decode: counts.decode + (tail?.decode ?? 0),
        getImageData: counts.getImageData + (tail?.getImageData ?? 0),
      } })
      import '${moduleUrl.href}'
      post({ type: 'ready' })
    `,
        ],
        { type: 'text/javascript' },
      )
      const worker = new Worker(URL.createObjectURL(instrumented), { type: 'module' })
      return new Promise((resolve, reject) => {
        const frames = []
        let start
        worker.onerror = (error) => reject(new Error(error.message))
        worker.onmessage = ({ data }) => {
          if (data.type === 'ready') {
            start = performance.now()
            worker.postMessage({ type: 'analyze', jobId: 'bench', input })
          } else if (data.type === 'progress') {
            frames.push(...data.frames)
          } else if (data.status === 'complete') {
            resolve({ ms: performance.now() - start, frames, ...data.counts })
          } else {
            reject(new Error(data.message))
          }
        }
      })
    },
    { duration, offsets, resolution, parallel: process.env.VITE_PARALLEL_TIMELINE_DIFF === '1' },
  )
  const { frames, ...counts } = result
  const statuses = {}
  for (const { status } of frames) statuses[status] = (statuses[status] ?? 0) + 1
  console.log(
    JSON.stringify({
      chromium: browser.version(),
      duration,
      offsets,
      resolution,
      ...counts,
      statuses,
      highlighted: frames.filter((frame) => frame.differenceRate >= 0.02).length,
      sha256: createHash('sha256').update(JSON.stringify(frames)).digest('hex'),
    }),
  )
  if (!statuses.compared || statuses.error || statuses.unsupported) process.exitCode = 1
} finally {
  await browser?.close()
  await server.close()
}
