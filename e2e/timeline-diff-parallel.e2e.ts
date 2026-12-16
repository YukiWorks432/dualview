import path from 'node:path'

import { expect, test } from '@playwright/test'

import type { TimelineDiffFrameScore } from '../src/lib/media/timelineDiff'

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
  await page
    .locator('input')
    .setInputFiles(
      ['a', 'b'].map((side) => path.join(process.cwd(), 'e2e', 'fixtures', `split-${side}.mp4`)),
    )

  for (const mode of ['serial', 'parallel', 'failure'] as const) {
    const result = await page.evaluate(async (mode) => {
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
      // Keep eligibility independent of CI runner CPU/memory limits. Observe the actual
      // nested worker and inject a load failure before the first tail result in one run.
      const moduleUrl = new URL('/src/lib/media/timelineDiff.worker.ts', location.href)
      const script = `
        Object.defineProperties(navigator, {
          hardwareConcurrency: { value: 4 }, deviceMemory: { value: 8 },
        })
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
      try {
        await new Promise<void>((resolve, reject) => {
          worker.onerror = (event) => reject(new Error(event.message))
          worker.onmessage = ({ data }) => {
            if (data.type === 'ready') worker.postMessage({ type: 'analyze', jobId: 'test', input })
            if (data.type === 'split') splits++
            if (data.type === 'tailProgress') tailProgress = true
            if (data.type === 'progress') frames.push(...data.frames)
            if (data.type === 'finished') {
              if (data.status === 'complete') resolve()
              else reject(new Error(data.message))
            }
          }
        })
        return { frames, splits, tailProgress }
      } finally {
        worker.terminate()
        URL.revokeObjectURL(url)
      }
    }, mode)
    expect(result.splits).toBe(mode === 'serial' ? 0 : 1)
    expect(result.tailProgress).toBe(mode === 'parallel')
    expect(result.frames).toHaveLength(100)
    for (const [i, frame] of result.frames.entries()) {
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
