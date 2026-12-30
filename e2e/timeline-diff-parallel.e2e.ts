import path from 'node:path'

import { expect, test, type Page } from '@playwright/test'

import type { TimelineDiffFrameScore } from '../src/lib/media/timelineDiff'
import type {
  ResumePoint,
  TimelineDiffRange,
  TimelineDiffWorkerResponse,
} from '../src/lib/media/timelineDiffParallel'

test('compares the frames across an AVC split exactly once, including after worker failure', async ({
  page,
}) => {
  await page.route('**/parallel.html', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<input type="file" multiple>' }),
  )
  await page.goto('/parallel.html')
  const avc = await page.evaluate(async () => {
    const config = await VideoDecoder.isConfigSupported({ codec: 'avc1.64000a' })
    return config.supported
  })
  test.skip(!avc, 'This Chromium build does not support H.264 decoding.')
  let baseline: TimelineDiffFrameScore[] = []
  let saved: ResumePoint | undefined
  for (const mode of [
    'serial',
    'parallel',
    'overview-timeout',
    'overview-failure',
    'failure',
    'priority-timeout',
    'batch-context-restored',
    'batch-read-failure',
    'staggered',
    'low-memory',
    'cancel',
    'cancel-with-tail',
    'reuse-tail',
    'reject-tail',
    'resume-before',
    'resume-at',
    'resume-after',
    'resume-last',
    'stale',
    'long-serial',
    'three-way',
    'third-failure',
    'resume-balanced',
    'resume-default-past-split',
    'resume-priority-past-split',
  ] as const) {
    const longer = [
      'long-serial',
      'three-way',
      'third-failure',
      'resume-balanced',
      'resume-default-past-split',
      'resume-priority-past-split',
    ].includes(mode)
    const duration = longer ? 30 : 10
    const fixture = longer ? 'partition' : 'split'
    await page
      .locator('input[type="file"]')
      .setInputFiles(
        [mode === 'staggered' ? 'early-a' : 'a', 'b'].map((side) =>
          path.join(process.cwd(), 'e2e', 'fixtures', `${fixture}-${side}.mp4`),
        ),
      )

    const result = await page.evaluate(
      async ({ mode, baseline, duration, saved }) => {
        const files = [...document.querySelector<HTMLInputElement>('input[type="file"]')!.files!]
        const sources = files.map((file, i) => ({
          file,
          id: i ? 'b' : 'a',
          type: 'video',
          hasAlpha: false,
        }))
        const [a, b] = sources.map(({ id }) => ({
          id,
          trackId: 'track-' + id,
          mediaId: id,
          startTime: 0,
          endTime: duration,
          inPoint: 0,
          outPoint: duration,
        }))
        const serial = mode === 'serial' || mode === 'long-serial'
        const input = {
          duration,
          clipsA: [a],
          clipsB: [b],
          sources,
          colorThreshold: 0.1,
          resolution: 'standard',
          parallel: !serial,
          previewPriority: mode === 'priority-timeout' ? 'avc' : undefined,
          overview: mode === 'overview-timeout' || mode === 'overview-failure',
          readbackBatchSize: serial ? 1 : 8,
          diagnosticThreeWay: mode === 'three-way' || mode === 'third-failure',
          balanceResume: mode === 'resume-balanced',
          priority: mode === 'resume-priority-past-split' ? { time: 25 } : undefined,
        }
        const prefixes: Partial<Record<typeof mode, number>> = {
          'resume-before': 23,
          'resume-at': 50,
          'resume-after': 51,
          'resume-last': 99,
          'resume-balanced': 180,
          'resume-default-past-split': 199,
          'resume-priority-past-split': 199,
          stale: 49,
        }
        const reuse = mode === 'reuse-tail' || mode === 'reject-tail'
        const prefix = prefixes[mode] ?? 0
        const resume = reuse
          ? saved!
          : prefix
            ? {
                totalFrames: duration * 10,
                ranges: [
                  {
                    startIndex: 0,
                    intervals: baseline
                      .slice(0, prefix)
                      .map(({ startTime, endTime }) => ({ startTime, endTime })),
                  },
                ],
              }
            : undefined
        if (mode === 'reject-tail') resume!.ranges[1].intervals[0].startTime += 0.01
        if (mode === 'stale') resume!.ranges[0].intervals[1].endTime = 0.19
        const retained = new Set(
          resume?.ranges.flatMap(({ startIndex, intervals }) =>
            intervals.map((_, offset) => startIndex + offset),
          ),
        )
        const testStore =
          mode === 'cancel-with-tail' || mode === 'reuse-tail'
            ? await import('/e2e/timelineDiffProgressFixture.tsx')
            : undefined
        if (mode === 'cancel-with-tail' && testStore) {
          testStore.mountTimelineDiffProgressFixture()
          testStore.useTimelineDiffStore.getState().beginAnalysis('test', 'split')
        }
        if (mode === 'reuse-tail') testStore?.useTimelineDiffStore.getState().resumeAnalysis('test')
        // Keep eligibility independent of CI runner CPU/memory limits. Observe the actual
        // nested worker and inject a load failure before the first tail result in one run.
        const moduleUrl = new URL('/src/lib/media/timelineDiff.worker.ts', location.href)
        const script = `
        Object.defineProperties(navigator, {
          hardwareConcurrency: { value: 8 }, deviceMemory: { value: ${mode === 'low-memory' ? 4 : 8} },
        })
        let tailStopped = false
        let batchFailed = false
        if (${mode === 'overview-timeout'}) {
          const timeout = AbortSignal.timeout
          const decode = VideoDecoder.prototype.decode
          const flush = VideoDecoder.prototype.flush
          let blocked
          let sampling = false
          AbortSignal.timeout = function (ms) {
            const signal = timeout.call(this, ms)
            sampling = true
            signal.addEventListener('abort', () => { sampling = false }, { once: true })
            return signal
          }
          VideoDecoder.prototype.decode = function (chunk) {
            if (sampling && !blocked) {
              blocked = this
              postMessage({ type: 'overview-interrupted' })
            }
            if (this !== blocked) return decode.call(this, chunk)
          }
          VideoDecoder.prototype.flush = function () {
            return this === blocked ? new Promise(() => {}) : flush.call(this)
          }
        }
        if (${mode === 'overview-failure'}) {
          const read = OffscreenCanvasRenderingContext2D.prototype.getImageData
          OffscreenCanvasRenderingContext2D.prototype.getImageData = function (...args) {
            OffscreenCanvasRenderingContext2D.prototype.getImageData = read
            postMessage({ type: 'overview-interrupted' })
            throw new Error('Overview readback failed')
          }
        }
        if (${mode === 'batch-context-restored' || mode === 'batch-read-failure'}) {
          const read = OffscreenCanvasRenderingContext2D.prototype.getImageData
          OffscreenCanvasRenderingContext2D.prototype.getImageData = function (...args) {
            const broken = ${mode === 'batch-read-failure'}
            if (!batchFailed && args[3] > 64) {
              batchFailed = true
              if (broken) throw new Error('Batch readback failed')
              const image = read.apply(this, args)
              // Simulate a restored surface whose previously drawn tiles were lost.
              this.canvas.dispatchEvent(new Event('contextlost'))
              image.data.fill(255, 0, 64 * 64 * 4)
              return image
            }
            if (broken && batchFailed && !tailStopped)
              throw new Error('Individual read failed while the tail was running')
            return read.apply(this, args)
          }
        }
        if (${mode === 'cancel-with-tail'}) {
          const read = OffscreenCanvasRenderingContext2D.prototype.getImageData
          OffscreenCanvasRenderingContext2D.prototype.getImageData = function (...args) {
            // Each fixture frame is 64 px tall. Delay the parent by the same
            // amount per frame regardless of how many rows a read groups.
            const deadline = performance.now() + 15 * (args[3] / 64)
            while (performance.now() < deadline) {}
            return read.apply(this, args)
          }
        }
        if (${mode === 'cancel' || mode === 'cancel-with-tail'}) {
          const post = self.postMessage.bind(self)
          self.postMessage = data => {
            post(data)
            if (${mode === 'cancel'} ? data.type === 'progress' : data.type === 'progress' && data.worker === 1) {
              self.dispatchEvent(new MessageEvent('message',{data:{type:'cancel',jobId:data.jobId}}))
            }
          }
        }
        let workers = 0
        self.Worker = class extends Worker {
          constructor(url, options) {
            postMessage({ type: 'split' })
            const failed = ${mode === 'failure'} || (++workers === 2 && ${mode === 'third-failure'})
            const broken = new Blob(['throw new Error("worker unavailable")'], { type: 'text/javascript' })
            const idle = new Blob(['self.onmessage = () => {}'], { type: 'text/javascript' })
            super(failed ? URL.createObjectURL(broken) : ${mode === 'batch-read-failure' || mode === 'priority-timeout'} ? URL.createObjectURL(idle) : url, options)
          }
          terminate() {
            tailStopped = true
            super.terminate()
          }
        }
        import '${moduleUrl.href}'
        postMessage({ type: 'ready' })
      `
        const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }))
        const worker = new Worker(url, { type: 'module' })
        const frames: TimelineDiffFrameScore[] = []
        let received = 0
        let splits = 0
        let overviewInterrupted = false
        let overviewSamples = 0
        let firstTail: TimelineDiffRange | undefined
        let completedBeforeTail: number | undefined
        let finished: Extract<TimelineDiffWorkerResponse, { type: 'finished' }> | undefined
        const seeking =
          mode === 'priority-timeout'
            ? setInterval(() => {
                // 停止中に確定済みの同じ位置を選び直しても、無応答なら親が引き取る。
                worker.postMessage({ type: 'previewActivity', jobId: 'test', playing: false })
                worker.postMessage({ type: 'priority', jobId: 'test', priority: { time: 0 } })
              }, 1200)
            : undefined
        try {
          await new Promise<void>((resolve, reject) => {
            worker.onerror = (event) => reject(new Error(event.message))
            worker.onmessage = ({ data }) => {
              if (data.type === 'ready')
                worker.postMessage({ type: 'analyze', jobId: 'test', input, resume })
              if (data.type === 'split') splits++
              if (data.type === 'overview-interrupted') overviewInterrupted = true
              if (data.type === 'overview') overviewSamples++
              if (data.type === 'progress') {
                const { range, worker, totalFrames } = data as Extract<
                  TimelineDiffWorkerResponse,
                  { type: 'progress' }
                >
                if (worker === 1 && !firstTail) {
                  firstTail = range
                  completedBeforeTail = received
                }
                for (const [offset, frame] of range.frames.entries()) {
                  const index = range.startIndex + offset
                  if (frames[index] || retained.has(index)) {
                    reject(new Error('Already compared interval was evaluated again: ' + index))
                    return
                  }
                  frames[index] = frame
                  received++
                }
                testStore?.useTimelineDiffStore
                  .getState()
                  .receiveFrames('test', range, totalFrames, worker)
              }
              if (data.type === 'finished') {
                finished = data
                if (data.status === 'partial' || data.status === 'complete') {
                  testStore?.useTimelineDiffStore
                    .getState()
                    .finishAnalysis('test', data.status, data.message, data.resumable)
                }
                resolve()
              }
            }
          })
          const state = testStore?.useTimelineDiffStore.getState()
          const captured = state?.comparedRanges.map(({ startIndex, endIndex }) => ({
            startIndex,
            intervals: state.frameTable
              .slice(startIndex, endIndex)
              .map(({ startTime, endTime }) => ({ startTime, endTime })),
          }))
          return {
            frames: frames.flat(),
            retained: [...retained],
            splits,
            overviewInterrupted,
            overviewSamples,
            finished,
            firstTail,
            completedBeforeTail,
            captured: captured ? { totalFrames: duration * 10, ranges: captured } : undefined,
          }
        } finally {
          clearInterval(seeking)
          worker.terminate()
          URL.revokeObjectURL(url)
        }
      },
      { mode, baseline, duration, saved },
    )
    const serial = mode === 'serial' || mode === 'long-serial'
    if (serial) baseline = result.frames
    if (mode === 'cancel') {
      expect(result.finished).toMatchObject({ status: 'partial', resumable: true })
      expect(result.frames).toHaveLength(1)
      continue
    }
    if (mode === 'cancel-with-tail') {
      expect(result.finished).toMatchObject({ status: 'partial', resumable: true })
      expect(result.firstTail?.startIndex).toBe(50)
      expect(result.completedBeforeTail).toBeLessThan(50)
      expect(result.firstTail?.frames[0].differenceRate).toBe(1)
      expect(result.captured?.ranges[1]?.startIndex).toBe(50)
      const [prefixRange, tailRange] = result.captured!.ranges
      const gapStart = prefixRange.intervals.at(-1)!.endTime
      const gapEnd = tailRange.intervals[0].startTime
      expect(gapStart).toBeLessThan(gapEnd)
      await verifyRetainedLane(page, (gapStart + gapEnd) / 2)
      saved = result.captured
      continue
    }
    if (mode === 'reuse-tail') {
      expect(result.finished?.reusedFrames).toBe(result.retained.length)
      await expect(page.getByText(/^Scanned 100%/)).toBeVisible()
      await expect(page.getByText('1 found', { exact: true })).toBeVisible()
    }
    if (mode === 'stale' || mode === 'reject-tail') {
      expect(result.finished?.status).toBe('stale')
      expect(result.frames).toEqual([])
      continue
    }
    const expectedTail = {
      parallel: 50,
      staggered: 50,
      'resume-before': 50,
      'three-way': 200,
      'third-failure': 100,
      'resume-balanced': 50,
      'resume-priority-past-split': 50,
    }
    expect(result.finished, `${mode}: ${JSON.stringify(result.finished?.fallback)}`).toMatchObject({
      status: 'complete',
      ...(mode === 'batch-context-restored' ||
      mode === 'overview-timeout' ||
      mode === 'overview-failure'
        ? {}
        : {
            tailFrames: expectedTail[mode as keyof typeof expectedTail] ?? 0,
          }),
    })
    if (mode === 'three-way' || mode === 'third-failure') {
      expect(result.finished).toMatchObject({ splitIndex: 100, secondSplitIndex: 200 })
      expect(result.splits).toBe(2)
    }
    if (mode === 'third-failure') {
      expect(result.finished?.fallback).toEqual({ reason: 'worker-error', index: 200 })
    }
    if (mode === 'resume-default-past-split') {
      expect(result.splits).toBe(0)
      expect(result.finished?.fallback).toEqual({ reason: 'past-split', index: 199 })
    }
    if (mode === 'resume-priority-past-split') {
      expect(result.firstTail?.frames[0].startTime).toBe(25)
      expect(result.finished?.fallback).toBeUndefined()
    }
    if (mode === 'resume-balanced') {
      expect(result.finished?.splitIndex).toBe(250)
    }
    if (mode === 'failure')
      expect(result.finished?.fallback).toEqual({ reason: 'worker-error', index: 50 })
    if (mode === 'priority-timeout')
      expect(result.finished?.fallback).toEqual({ reason: 'timeout', index: 50 })
    if (mode === 'overview-timeout' || mode === 'overview-failure') {
      expect(result.overviewInterrupted).toBe(true)
      expect(result.overviewSamples).toBe(0)
      expect(result.finished?.overviewMs).toBeLessThan(1000)
    }
    if (mode === 'batch-context-restored' || mode === 'batch-read-failure') {
      expect(result.finished?.fallback).toEqual({ reason: 'parent-error', index: 1 })
    }
    if (mode === 'low-memory')
      expect(result.finished?.fallback).toEqual({ reason: 'device', index: 0 })
    const retained = new Set(result.retained)
    if (!serial)
      expect(result.frames, mode).toEqual(baseline.filter((_, index) => !retained.has(index)))
    expect(result.frames, mode).toHaveLength(duration * 10 - retained.size)
    for (const frame of result.frames) {
      const i = Math.round(frame.startTime * 10)
      expect(frame.startTime).toBeCloseTo(i / 10, 6)
      expect(frame.endTime).toBeCloseTo((i + 1) / 10, 6)
      expect(frame).toMatchObject({
        status: 'compared',
        clipAId: 'a',
        clipBId: 'b',
        differenceRate: (
          longer ? (i >= 99 && i <= 101) || (i >= 199 && i <= 201) : i >= 49 && i <= 51
        )
          ? 1
          : 0,
      })
    }
  }
})

async function verifyRetainedLane(page: Page, gapTime: number) {
  await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible()
  const lane = page.getByRole('img', { name: /Read-only A\/B difference lane/ })
  await expect
    .poll(() =>
      lane.evaluate((canvas: HTMLCanvasElement, gapTime) => {
        const context = canvas.getContext('2d')!
        const scale = canvas.width / canvas.getBoundingClientRect().width
        const colorsAt = (time: number) => {
          const { data } = context.getImageData(Math.round(time * 160 * scale) - 4, 2, 8, 1)
          return new Set(
            Array.from({ length: 8 }, (_, i) => data.slice(i * 4, i * 4 + 3).join(',')),
          )
        }
        return {
          comparedColors: colorsAt(0.05).size,
          unscannedColors: colorsAt(gapTime).size,
          tailDiffersFromPrefix: !colorsAt(0.05).has([...colorsAt(5.05)][0]),
          tailColors: colorsAt(5.05).size,
        }
      }, gapTime),
    )
    .toEqual({ comparedColors: 1, unscannedColors: 2, tailDiffersFromPrefix: true, tailColors: 1 })
}

for (const { format, sourceWidth, height } of [
  { format: 'uhd', sourceWidth: 3840, height: 360 },
  { format: 'dci', sourceWidth: 4096, height: 338 },
]) {
  test(`the ${format} comparison path preserves the reference pixels, including thin lines and edges`, async ({
    page,
  }) => {
    await page.route('**/scale.html', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<input type="file">' }),
    )
    await page.goto('/scale.html')
    const avc = await page.evaluate(
      async () => (await VideoDecoder.isConfigSupported({ codec: 'avc1.640033' })).supported,
    )
    test.skip(!avc, 'This Chromium build does not support 4K H.264 decoding.')
    await page
      .locator('input')
      .setInputFiles(path.join(process.cwd(), 'e2e', 'fixtures', `scale-${format}.mp4`))
    for (const frequent of [false, true]) {
      const results = await page.evaluate(
        async (options) => {
          const file = document.querySelector('input')!.files![0]
          const worker = new Worker('/e2e/timeline-diff-scale.worker.ts', { type: 'module' })
          try {
            return await new Promise<
              {
                time: number
                size: [number, number]
                equal: boolean
                packedEqual: boolean
                edge: number
              }[]
            >((resolve, reject) => {
              worker.onmessage = ({ data }) =>
                Array.isArray(data) ? resolve(data) : reject(new Error(data))
              worker.onerror = (e) => reject(new Error(e.message))
              worker.postMessage({ file, ...options })
            })
          } finally {
            worker.terminate()
          }
        },
        { frequent, sourceWidth, height },
      )
      expect(results.map((r) => r.time)).toEqual([0, 0.5, 1])
      expect(results.map((r) => r.size)).toEqual([
        [640, height],
        [640, height],
        [640, height],
      ])
      expect(results.map((r) => r.equal && r.packedEqual)).toEqual([true, true, true])
      expect(results[1].edge).toBeLessThan(results[0].edge)
    }
  })
}

test('DCI shares each aligned pair and preserves comparisons across scaling failures', async ({
  page,
}) => {
  await page.route('**/scale.html', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<input type="file">' }),
  )
  await page.goto('/scale.html')
  const avc = await page.evaluate(
    async () => (await VideoDecoder.isConfigSupported({ codec: 'avc1.640033' })).supported,
  )
  test.skip(!avc, 'This Chromium build does not support DCI 4K H.264 decoding.')
  await page.locator('input').setInputFiles(path.join('e2e', 'fixtures', 'scale-dci.mp4'))

  const results = await page.evaluate(async () => {
    const file = document.querySelector('input')!.files![0]
    const moduleUrl = new URL('/src/lib/media/timelineDiff.worker.ts', location.href)
    async function compare(separateScale: boolean, offset = 0, failDraw = false, batchSize = 1) {
      const bootstrap = `
        if (${failDraw}) {
          const draw = OffscreenCanvasRenderingContext2D.prototype.drawImage
          OffscreenCanvasRenderingContext2D.prototype.drawImage = function (...args) {
            if (this.canvas.width === 1280 && this.canvas.height === 676) {
              OffscreenCanvasRenderingContext2D.prototype.drawImage = draw
              throw new Error('Intermediate canvas could not be drawn')
            }
            return draw.apply(this, args)
          }
        }
        await import(${JSON.stringify(moduleUrl.href)})
        postMessage({ type: 'loaded' })
      `
      const url = URL.createObjectURL(new Blob([bootstrap], { type: 'text/javascript' }))
      const worker = new Worker(url, { type: 'module' })
      const duration = offset ? 1 : 1.5
      const clip = (id: string, inPoint: number) => ({
        id,
        trackId: id,
        mediaId: 'dci',
        startTime: 0,
        endTime: duration,
        inPoint,
        outPoint: duration + inPoint,
      })
      try {
        return await new Promise<{
          frames: TimelineDiffFrameScore[]
          finished: Extract<TimelineDiffWorkerResponse, { type: 'finished' }>
        }>((resolve, reject) => {
          const frames: TimelineDiffFrameScore[] = []
          worker.onmessage = ({
            data,
          }: MessageEvent<TimelineDiffWorkerResponse | { type: 'loaded' }>) => {
            if (data.type === 'loaded') {
              worker.postMessage({
                type: 'analyze',
                jobId: 'dci',
                input: {
                  sources: [{ id: 'dci', file, type: 'video', hasAlpha: false }],
                  clipsA: [clip('a', 0)],
                  clipsB: [clip('b', offset)],
                  duration,
                  resolution: 'standard',
                  colorThreshold: 0,
                  parallel: false,
                  overview: false,
                  separateScale,
                  profile: true,
                  readbackBatchSize: batchSize,
                },
              })
            } else if (data.type === 'progress') {
              const { startIndex, frames: compared } = data.range
              for (const [offset, frame] of compared.entries()) frames[startIndex + offset] = frame
            } else if (data.type === 'finished') {
              resolve({ frames, finished: data })
            }
          }
          worker.onerror = (event) => reject(new Error(event.message))
        })
      } finally {
        worker.terminate()
        URL.revokeObjectURL(url)
      }
    }
    return {
      reference: await compare(false),
      packed: await compare(true),
      shiftedReference: await compare(false, 0.5),
      shifted: await compare(true, 0.5),
      recovered: await compare(true, 0, true, 2),
    }
  })
  const { reference, packed, shiftedReference, shifted, recovered } = results
  expect(reference.frames.map(({ status }) => status)).toEqual(['compared', 'compared', 'compared'])
  expect(packed.frames).toEqual(reference.frames)
  expect(packed.finished.profile?.[0].readbacks).toBe(3)
  expect(shiftedReference.frames.some(({ differenceRate }) => (differenceRate ?? 0) > 0)).toBe(true)
  expect(shifted.frames).toEqual(shiftedReference.frames)
  expect(shifted.finished.profile?.[0].readbacks).toBe(4)
  expect(recovered.frames).toEqual(reference.frames)
  expect(recovered.finished.profile?.[0].scaledFrames).toBe(3)
})
