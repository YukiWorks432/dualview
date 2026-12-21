import path from 'node:path'

import { expect, test, type Page } from '@playwright/test'

import type { TimelineDiffFrameScore } from '../src/lib/media/timelineDiff'
import type {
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
  let saved: { prefix: number; tail: TimelineDiffRange } | undefined
  for (const mode of [
    'serial',
    'parallel',
    'failure',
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
  ] as const) {
    const longer = ['long-serial', 'three-way', 'third-failure', 'resume-balanced'].includes(mode)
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
          readbackBatchSize: serial ? 1 : 8,
          diagnosticThreeWay: mode === 'three-way' || mode === 'third-failure',
          previewTail: mode === 'cancel-with-tail',
          balanceResume: mode === 'resume-balanced',
        }
        const prefixes: Partial<Record<typeof mode, number>> = {
          'resume-before': 23,
          'resume-at': 50,
          'resume-after': 51,
          'resume-last': 99,
          'resume-balanced': 180,
          stale: 49,
        }
        const reuse = mode === 'reuse-tail' || mode === 'reject-tail'
        const prefix = reuse ? saved!.prefix : (prefixes[mode] ?? 0)
        const resume = prefix
          ? {
              totalFrames: duration * 10,
              savedTail: reuse ? saved?.tail : undefined,
              intervals: baseline
                .slice(0, prefix)
                .map(({ startTime, endTime }) => ({ startTime, endTime })),
            }
          : undefined
        if (mode === 'reject-tail') resume!.savedTail!.frames[0].startTime += 0.01
        if (mode === 'stale' && resume) resume.intervals[1].endTime = 0.19
        // Keep eligibility independent of CI runner CPU/memory limits. Observe the actual
        // nested worker and inject a load failure before the first tail result in one run.
        const moduleUrl = new URL('/src/lib/media/timelineDiff.worker.ts', location.href)
        const script = `
        Object.defineProperties(navigator, {
          hardwareConcurrency: { value: 8 }, deviceMemory: { value: ${mode === 'low-memory' ? 4 : 8} },
        })
        let tailStopped = false
        let batchFailed = false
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
            if (${mode === 'cancel'} ? data.type === 'progress' : data.type === 'preview' && data.range) {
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
            super(failed ? URL.createObjectURL(broken) : ${mode === 'batch-read-failure'} ? URL.createObjectURL(idle) : url, options)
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
        let splits = 0
        let firstPreview: TimelineDiffRange | undefined
        let completedBeforePreview: number | undefined
        let finished: Extract<TimelineDiffWorkerResponse, { type: 'finished' }> | undefined
        try {
          await new Promise<void>((resolve, reject) => {
            worker.onerror = (event) => reject(new Error(event.message))
            worker.onmessage = ({ data }) => {
              if (data.type === 'ready')
                worker.postMessage({ type: 'analyze', jobId: 'test', input, resume })
              if (data.type === 'split') splits++
              if (data.type === 'progress') frames.push(...data.frames)
              if (data.type === 'preview' && data.range && !firstPreview) {
                firstPreview = data.range
                completedBeforePreview = frames.length
              }
              if (data.type === 'finished') {
                finished = data
                resolve()
              }
            }
          })
          return { frames, splits, finished, prefix, firstPreview, completedBeforePreview }
        } finally {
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
      const tail = result.finished?.savedTail
      expect(result.finished).toMatchObject({ status: 'partial', resumable: true })
      expect(tail?.startIndex).toBe(50)
      expect(result.completedBeforePreview).toBeLessThan(50)
      expect(result.firstPreview?.frames[0].differenceRate).toBe(1)
      expect(tail?.frames.length).toBeGreaterThan(0)
      await verifyProvisionalProgress(page, result.firstPreview!, baseline)
      saved = { prefix: result.frames.length, tail: tail! }
      continue
    }
    if (mode === 'reuse-tail') expect(result.finished?.reusedFrames).toBe(saved?.tail.frames.length)
    if (mode === 'reject-tail') expect(result.finished?.reusedFrames).toBe(0)
    if (mode === 'stale') {
      expect(result.finished?.status).toBe('stale')
      expect(result.frames).toEqual([])
      continue
    }
    const expectedTail = {
      parallel: 50,
      'reject-tail': 50,
      staggered: 50,
      'resume-before': 50,
      'three-way': 200,
      'third-failure': 100,
      'resume-balanced': 50,
    }
    expect(result.finished, mode).toMatchObject({
      status: 'complete',
      tailFrames: expectedTail[mode as keyof typeof expectedTail] ?? 0,
    })
    if (mode === 'three-way' || mode === 'third-failure') {
      expect(result.finished).toMatchObject({ splitIndex: 100, secondSplitIndex: 200 })
      expect(result.splits).toBe(2)
    }
    if (mode === 'third-failure') {
      expect(result.finished?.fallback).toEqual({ reason: 'worker-error', index: 200 })
    }
    if (mode === 'resume-balanced') {
      expect(result.finished?.splitIndex).toBe(250)
    }
    if (mode === 'failure')
      expect(result.finished?.fallback).toEqual({ reason: 'worker-error', index: 50 })
    if (mode === 'batch-context-restored' || mode === 'batch-read-failure') {
      expect(result.finished?.fallback).toEqual({ reason: 'parent-error', index: 1 })
    }
    if (mode === 'low-memory')
      expect(result.finished?.fallback).toEqual({ reason: 'device', index: 0 })
    if (!serial) expect(result.frames, mode).toEqual(baseline.slice(result.prefix))
    expect(result.frames, mode).toHaveLength(duration * 10 - result.prefix)
    for (const [relative, frame] of result.frames.entries()) {
      const i = relative + result.prefix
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

async function verifyProvisionalProgress(
  page: Page,
  preview: TimelineDiffRange,
  completeFrames: TimelineDiffFrameScore[],
) {
  await page.evaluate(
    async ({ prefix, preview }) => {
      const { mountTimelineDiffProgressFixture, useTimelineDiffStore } =
        await import('/e2e/timelineDiffProgressFixture.tsx')
      mountTimelineDiffProgressFixture()
      const store = useTimelineDiffStore.getState()
      store.beginAnalysis('display', 'split')
      store.appendFrames('display', prefix, 28, 100, prefix.at(-1)?.endTime)
      store.updatePreview('display', 0, { ...preview, frames: preview.frames.slice(0, 1) })
    },
    { prefix: completeFrames.slice(0, 28), preview },
  )

  const progress = page.getByText(/^Scanned \d+%/)
  await expect(progress).toHaveAttribute('title', '28% confirmed from the start')
  await expect(progress).toHaveText('Scanned 29%')
  await expect(page.getByText('1 found (1 provisional)')).toBeVisible()

  const lane = page.getByRole('img', { name: /Read-only A\/B difference lane/ })
  await expect
    .poll(() =>
      lane.evaluate((canvas: HTMLCanvasElement) => {
        const context = canvas.getContext('2d')!
        const scale = canvas.width / canvas.getBoundingClientRect().width
        const pixelsAt = (x: number) => {
          const { data } = context.getImageData(Math.round(x * scale), 2, 32, 1)
          return Array.from({ length: 32 }, (_, i) => data.slice(i * 4, i * 4 + 3).join(','))
        }
        const compared = pixelsAt(0).slice(2, 12)
        const unscanned = pixelsAt(600)
        const periodic = unscanned.some(
          (_, offset) =>
            offset > 1 &&
            offset < unscanned.length / 2 &&
            unscanned.slice(offset).every((color, i) => color === unscanned[i]),
        )
        return {
          comparedColors: new Set(compared).size,
          unscannedColors: new Set(unscanned).size,
          periodic,
        }
      }),
    )
    .toEqual({ comparedColors: 1, unscannedColors: 2, periodic: true })

  await page.evaluate(async () => {
    const { useTimelineDiffStore } = await import('/e2e/timelineDiffProgressFixture.tsx')
    useTimelineDiffStore.getState().updatePreview('display', 0, null)
  })
  await expect(progress).toHaveText('Scanned 28%')

  await page.evaluate(async (frames) => {
    const { useTimelineDiffStore } = await import('/e2e/timelineDiffProgressFixture.tsx')
    const store = useTimelineDiffStore.getState()
    store.appendFrames('display', frames.slice(28), 100, 100)
    store.finishAnalysis('display', 'complete')
  }, completeFrames)
  await expect(progress).toHaveText(/^Scanned 100% · \d+\.\d s$/)
  await expect(page.getByText('1 found', { exact: true })).toBeVisible()
}

test('the 4K comparison path preserves the reference pixels, including thin lines and edges', async ({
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
    .setInputFiles(path.join(process.cwd(), 'e2e', 'fixtures', 'scale-uhd.mp4'))
  for (const frequent of [false, true]) {
    const results = await page.evaluate(async (frequent) => {
      const file = document.querySelector('input')!.files![0]
      const worker = new Worker('/e2e/timeline-diff-scale.worker.ts', { type: 'module' })
      try {
        return await new Promise<
          { time: number; equal: boolean; packedEqual: boolean; edge: number }[]
        >((resolve, reject) => {
          worker.onmessage = ({ data }) =>
            Array.isArray(data) ? resolve(data) : reject(new Error(data))
          worker.onerror = (e) => reject(new Error(e.message))
          worker.postMessage({ file, frequent })
        })
      } finally {
        worker.terminate()
      }
    }, frequent)
    expect(results.map((r) => r.time)).toEqual([0, 0.5, 1])
    expect(results.map((r) => r.equal && r.packedEqual)).toEqual([true, true, true])
    expect(results[1].edge).toBeLessThan(results[0].edge)
  }
})
