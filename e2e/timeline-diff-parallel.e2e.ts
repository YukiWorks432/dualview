import path from 'node:path'

import { expect, test } from '@playwright/test'

import type { TimelineDiffFrameScore } from '../src/lib/media/timelineDiff'
import type { TimelineDiffWorkerResponse } from '../src/lib/media/timelineDiffParallel'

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
  for (const mode of [
    'serial',
    'parallel',
    'failure',
    'staggered',
    'low-memory',
    'cancel',
    'resume-before',
    'resume-at',
    'resume-after',
    'resume-last',
    'stale',
  ] as const) {
    await page
      .locator('input')
      .setInputFiles(
        [mode === 'staggered' ? 'early-a' : 'a', 'b'].map((side) =>
          path.join(process.cwd(), 'e2e', 'fixtures', `split-${side}.mp4`),
        ),
      )

    const result = await page.evaluate(
      async ({ mode, baseline }) => {
        const files = [...document.querySelector('input')!.files!]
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
          endTime: 10,
          inPoint: 0,
          outPoint: 10,
        }))
        const input = {
          duration: 10,
          clipsA: [a],
          clipsB: [b],
          sources,
          colorThreshold: 0.1,
          resolution: 'standard',
          parallel: mode !== 'serial',
        }
        const prefixes: Partial<Record<typeof mode, number>> = {
          'resume-before': 23,
          'resume-at': 50,
          'resume-after': 51,
          'resume-last': 99,
          stale: 49,
        }
        const prefix = prefixes[mode] ?? 0
        const resume = prefix
          ? {
              totalFrames: 100,
              intervals: baseline
                .slice(0, prefix)
                .map(({ startTime, endTime }) => ({ startTime, endTime })),
            }
          : undefined
        if (mode === 'stale' && resume) resume.intervals[1].endTime = 0.19
        // Keep eligibility independent of CI runner CPU/memory limits. Observe the actual
        // nested worker and inject a load failure before the first tail result in one run.
        const moduleUrl = new URL('/src/lib/media/timelineDiff.worker.ts', location.href)
        const script = `
        Object.defineProperties(navigator, {
          hardwareConcurrency: { value: 4 }, deviceMemory: { value: ${mode === 'low-memory' ? 4 : 8} },
        })
        if (${mode === 'cancel'}) {
          const post = self.postMessage.bind(self)
          self.postMessage = data => {
            post(data)
            if (data.type === 'progress') {
              self.dispatchEvent(new MessageEvent('message',{data:{type:'cancel',jobId:data.jobId}}))
            }
          }
        }
        self.Worker = class extends Worker {
          constructor(url, options) {
            postMessage({ type: 'split' })
            const failed = ${mode === 'failure'}
            const broken = new Blob(['throw new Error("worker unavailable")'], { type: 'text/javascript' })
            super(failed ? URL.createObjectURL(broken) : url, options)
            this.addEventListener('message', ({data}) => {
              if (data.type === 'progress') postMessage({ type: 'tailProgress' })
            })
          }
        }
        import '${moduleUrl.href}'
        postMessage({ type: 'ready' })
      `
        const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }))
        const worker = new Worker(url, { type: 'module' })
        const frames: TimelineDiffFrameScore[] = []
        let splits = 0
        let tailProgress = false
        let finished: Extract<TimelineDiffWorkerResponse, { type: 'finished' }> | undefined
        try {
          await new Promise<void>((resolve, reject) => {
            worker.onerror = (event) => reject(new Error(event.message))
            worker.onmessage = ({ data }) => {
              if (data.type === 'ready')
                worker.postMessage({ type: 'analyze', jobId: 'test', input, resume })
              if (data.type === 'split') splits++
              if (data.type === 'tailProgress') tailProgress = true
              if (data.type === 'progress') frames.push(...data.frames)
              if (data.type === 'finished') {
                finished = data
                resolve()
              }
            }
          })
          return { frames, splits, tailProgress, finished, prefix }
        } finally {
          worker.terminate()
          URL.revokeObjectURL(url)
        }
      },
      { mode, baseline },
    )
    if (mode === 'serial') baseline = result.frames
    if (mode === 'cancel') {
      expect(result.finished).toMatchObject({ status: 'partial', resumable: true })
      expect(result.frames).toHaveLength(1)
      continue
    }
    if (mode === 'stale') {
      expect(result.finished?.status).toBe('stale')
      expect(result.frames).toEqual([])
      continue
    }
    const usesTail = ['parallel', 'staggered', 'resume-before'].includes(mode)
    expect(result.finished, mode).toMatchObject({
      status: 'complete',
      tailFrames: usesTail ? 50 : 0,
    })
    expect(result.splits, mode).toBe(usesTail || mode === 'failure' ? 1 : 0)
    expect(result.tailProgress, mode).toBe(usesTail)
    if (mode === 'failure')
      expect(result.finished?.fallback).toEqual({ reason: 'worker-error', index: 50 })
    if (mode === 'low-memory')
      expect(result.finished?.fallback).toEqual({ reason: 'device', index: 0 })
    if (mode !== 'serial') expect(result.frames, mode).toEqual(baseline.slice(result.prefix))
    expect(result.frames, mode).toHaveLength(100 - result.prefix)
    for (const [relative, frame] of result.frames.entries()) {
      const i = relative + result.prefix
      expect(frame.startTime).toBeCloseTo(i / 10, 6)
      expect(frame.endTime).toBeCloseTo((i + 1) / 10, 6)
      expect(frame).toMatchObject({
        status: 'compared',
        clipAId: 'a',
        clipBId: 'b',
        differenceRate: i >= 49 && i <= 51 ? 1 : 0,
      })
    }
  }
})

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
  const results = await page.evaluate(async () => {
    const file = document.querySelector('input')!.files![0]
    const worker = new Worker('/e2e/timeline-diff-scale.worker.ts', { type: 'module' })
    try {
      return await new Promise<{ time: number; equal: boolean; edge: number }[]>(
        (resolve, reject) => {
          worker.onmessage = ({ data }) =>
            Array.isArray(data) ? resolve(data) : reject(new Error(data))
          worker.onerror = (e) => reject(new Error(e.message))
          worker.postMessage(file)
        },
      )
    } finally {
      worker.terminate()
    }
  })
  expect(results.map((r) => r.time)).toEqual([0, 0.5, 1])
  expect(results.map((r) => r.equal)).toEqual([true, true, true])
  expect(results[1].edge).toBeLessThan(results[0].edge)
})
