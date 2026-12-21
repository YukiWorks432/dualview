import { ALL_FORMATS, BlobSource, CanvasSink, Input } from 'mediabunny'

import { createUhdScaler } from '../src/lib/media/timelineDiffScale'

function pixels(canvas: HTMLCanvasElement | OffscreenCanvas) {
  const context = canvas.getContext('2d')
  if (!context || !('getImageData' in context)) throw new Error('No 2D context')
  return context.getImageData(0, 0, 640, 360).data
}

self.onmessage = async ({ data }: MessageEvent<{ file: File; frequent: boolean }>) => {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(data.file) })
  try {
    const track = await input.getPrimaryVideoTrack()
    const scale = createUhdScaler(data.frequent)
    if (!track || !scale) throw new Error('The UHD scaler is unavailable')
    const reference = new CanvasSink(track, {
      width: 640,
      height: 360,
      fit: 'contain',
      poolSize: 1,
    })
    const sink = scale(track, reference)
    if (sink === reference) throw new Error('Expected the separate scaling path')
    const actual = sink.canvases()
    const shared = new OffscreenCanvas(640, 1440).getContext('2d', {
      alpha: false,
      willReadFrequently: data.frequent,
    })
    if (!shared) throw new Error('Expected a shared readback canvas')
    const scalePacked = createUhdScaler(data.frequent, undefined, true, shared)
    if (!scalePacked?.packed) throw new Error('Expected a shared readback canvas')
    const packedA = scalePacked(track, reference, 0).canvases()
    const packedB = scalePacked(track, reference, 360).canvases(0.5)
    const referenceB = reference.canvases(0.5)
    const results = []
    const expectedPacked: Uint8ClampedArray[] = []
    try {
      for await (const frame of reference.canvases()) {
        const next = await actual.next()
        if (next.done) throw new Error('Missing UHD frame')
        const a = pixels(frame.canvas)
        const b = pixels(next.value.canvas)
        scalePacked.setPackedOffset(expectedPacked.length * 360)
        const left = await packedA.next()
        if (left.done) throw new Error('Missing packed A frame')
        const right = await packedB.next()
        const other = await referenceB.next()
        if (right.done !== other.done) throw new Error('Missing packed B frame')
        if (!right.done && !other.done) {
          expectedPacked.push(a, pixels(other.value.canvas))
        }
        results.push({
          time: next.value.timestamp,
          equal: a.every((value, i) => value === b[i]),
          edge: b[639 * 4],
        })
      }
      if (!(await actual.next()).done) throw new Error('Unexpected extra UHD frame')
      const joined = shared.getImageData(0, 0, 640, 1440).data
      self.postMessage(
        results.map((result, index) => {
          const a = expectedPacked[index * 2]
          const b = expectedPacked[index * 2 + 1]
          const offset = index * 640 * 360 * 4 * 2
          const packedEqual =
            !a ||
            (a.every((value, i) => value === joined[offset + i]) &&
              b.every((value, i) => value === joined[offset + a.length + i]))
          return { ...result, packedEqual }
        }),
      )
    } finally {
      await Promise.all([actual.return(), packedA.return(), packedB.return(), referenceB.return()])
    }
  } catch (error) {
    self.postMessage(String(error))
  } finally {
    input.dispose()
  }
}
