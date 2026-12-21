import { ALL_FORMATS, BlobSource, CanvasSink, Input } from 'mediabunny'

import { createTimelineDiffScaler } from '../src/lib/media/timelineDiffScale'

function pixels(canvas: HTMLCanvasElement | OffscreenCanvas, height: number) {
  const context = canvas.getContext('2d')
  if (!context || !('getImageData' in context)) throw new Error('No 2D context')
  return context.getImageData(0, 0, 640, height).data
}

self.onmessage = async ({
  data,
}: MessageEvent<{ file: File; sourceWidth: number; height: number; frequent: boolean }>) => {
  const { sourceWidth, height, frequent } = data
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(data.file) })
  try {
    const track = await input.getPrimaryVideoTrack()
    const scale = createTimelineDiffScaler(sourceWidth, height, frequent)
    if (!track || !scale) throw new Error('The 4K scaler is unavailable')
    const reference = new CanvasSink(track, {
      width: 640,
      height,
      fit: 'contain',
      poolSize: 1,
    })
    const sink = scale(track, reference)
    if (sink === reference) throw new Error('Expected the separate scaling path')
    const actual = sink.canvases()
    const shared = new OffscreenCanvas(640, height * 4).getContext('2d', {
      alpha: false,
      willReadFrequently: frequent,
    })
    if (!shared) throw new Error('Expected a shared readback canvas')
    const scalePacked = createTimelineDiffScaler(
      sourceWidth,
      height,
      frequent,
      undefined,
      true,
      shared,
    )
    if (!scalePacked?.packed) throw new Error('Expected a shared readback canvas')
    const packedA = scalePacked(track, reference, 0).canvases()
    const packedB = scalePacked(track, reference, height).canvases(0.5)
    const referenceB = reference.canvases(0.5)
    const results = []
    const expectedPacked = new Map<number, Uint8ClampedArray>()
    try {
      for await (const frame of reference.canvases()) {
        const next = await actual.next()
        if (next.done) throw new Error('Missing 4K frame')
        const a = pixels(frame.canvas, height)
        const b = pixels(next.value.canvas, height)
        // 右端が変化する2コマ目を同じ位置に描き、前の組の画素が残らないことを確認する。
        const y = results.length < 2 ? 0 : height * 2
        scalePacked.setPackedOffset(y)
        const left = await packedA.next()
        if (left.done) throw new Error('Missing packed A frame')
        expectedPacked.set(y, a)
        const right = await packedB.next()
        const other = await referenceB.next()
        if (right.done !== other.done) throw new Error('Missing packed B frame')
        if (!right.done && !other.done) {
          expectedPacked.set(y + height, pixels(other.value.canvas, height))
        }
        results.push({
          time: next.value.timestamp,
          equal: a.every((value, i) => value === b[i]),
          size: [next.value.canvas.width, next.value.canvas.height],
          edge: b[639 * 4],
        })
      }
      if (!(await actual.next()).done) throw new Error('Unexpected extra 4K frame')
      const joined = pixels(shared.canvas, height * 4)
      const packedEqual = [...expectedPacked].every(([y, expected]) =>
        expected.every((value, i) => value === joined[y * 640 * 4 + i]),
      )
      self.postMessage(results.map((result) => ({ ...result, packedEqual })))
    } finally {
      await Promise.all([actual.return(), packedA.return(), packedB.return(), referenceB.return()])
    }
  } catch (error) {
    self.postMessage(String(error))
  } finally {
    input.dispose()
  }
}
