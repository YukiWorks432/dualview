import type { CanvasSink } from 'mediabunny'
import { describe, expect, it, vi } from 'vitest'

import { createTimelineFrameReader, hasDistinctTimestamps } from './timelineDiffFrameReader'

function request(timestamp: number) {
  return { timing: { timestamp, duration: 1 }, time: timestamp + 0.5 }
}

function frame(timestamp: number, alpha = false) {
  const getImageData = vi.fn<() => { data: Uint8ClampedArray }>(() => ({
    data: new Uint8ClampedArray([timestamp, 0, 0, 255]),
  }))
  const canvas = {
    width: 1,
    height: 1,
    getContext: () => ({ getImageData, getContextAttributes: () => ({ alpha }) }),
  } as unknown as OffscreenCanvas
  return { canvas, timestamp, duration: 1, getImageData }
}

describe('timeline frame reader', () => {
  it('requires unambiguous presentation timestamps before decoding sequentially', () => {
    const timestamps = (times: number[]) => times.map((time) => request(time).timing)
    expect(hasDistinctTimestamps(timestamps([0, 1, 1, 2]))).toBe(false)
    expect(hasDistinctTimestamps(timestamps([0, 1, 1.000001, 2]))).toBe(false)
    expect(hasDistinctTimestamps(timestamps([0, 1 / 60, 1 / 30]))).toBe(true)
  })

  it('keeps one forward iterator past 256 intervals and releases it on close', async () => {
    const release = vi.fn<() => void>()
    const sink = {
      canvases: vi.fn<CanvasSink['canvases']>(async function* () {
        try {
          for (let i = 0; i < 300; i++) yield frame(i)
        } finally {
          release()
        }
      }),
      getCanvas: vi.fn<CanvasSink['getCanvas']>(),
    }
    const reader = createTimelineFrameReader(sink, 300)
    for (let i = 0; i < 270; i++) {
      const pixels = await reader.read(request(i))
      expect(pixels.timing.timestamp).toBe(i)
    }
    expect(sink.canvases).toHaveBeenCalledOnce()
    expect(sink.canvases).toHaveBeenCalledWith(0.5, 300)
    expect(sink.getCanvas).not.toHaveBeenCalled()
    await reader.close()
    expect(release).toHaveBeenCalledOnce()
  })

  it('recovers the requested frame if a sparse iterator skips a timestamp', async () => {
    const sink = {
      canvases: vi.fn<CanvasSink['canvases']>(),
      getCanvas: vi.fn<CanvasSink['getCanvas']>(async (time) => frame(Math.floor(time))),
    }
    async function* samples() {
      yield frame(6)
      yield frame(4)
    }
    const reader = createTimelineFrameReader(sink, undefined, undefined, samples())
    expect((await reader.read(request(6))).data[0]).toBe(6)
    expect((await reader.read(request(2))).data[0]).toBe(2)
    expect((await reader.read(request(5))).data[0]).toBe(5)
    await reader.close()
  })

  it('reuses pixels for the same displayed frame while the other track advances', async () => {
    const a = frame(0, true)
    const b = frame(1)
    const sink = {
      canvases: vi.fn<CanvasSink['canvases']>(async function* () {
        yield a
        yield b
      }),
      getCanvas: vi.fn<CanvasSink['getCanvas']>(),
    }
    const reader = createTimelineFrameReader(sink, 2)
    const first = request(0)
    const pixels = await reader.read(first)
    expect(pixels.opaque).toBe(false)
    expect(await reader.read({ ...first, time: 0.9 })).toBe(pixels)
    expect(a.getImageData).toHaveBeenCalledOnce()
    expect((await reader.read(request(1))).data[0]).toBe(1)
    expect(b.getImageData).toHaveBeenCalledOnce()
    await reader.close()
  })

  it.each(['wrong timestamp', 'end', 'error'])(
    'recovers from %s without comparing stale pixels',
    async (failure) => {
      const stale = frame(1)
      const sink = {
        canvases: vi.fn<CanvasSink['canvases']>(async function* (start = 0) {
          if (start === 3.5) yield frame(3)
          else if (failure === 'wrong timestamp') yield stale
          else if (failure === 'error') throw new Error('decoder error')
        }),
        getCanvas: vi.fn<CanvasSink['getCanvas']>(async () => frame(2)),
      }
      const reader = createTimelineFrameReader(sink, 4)
      expect((await reader.read(request(2))).data[0]).toBe(2)
      expect(stale.getImageData).not.toHaveBeenCalled()
      expect(sink.getCanvas).toHaveBeenCalledWith(2.5)
      expect((await reader.read(request(3))).data[0]).toBe(3)
      expect(sink.getCanvas).toHaveBeenCalledOnce()
      await reader.close()
    },
  )

  it('uses single reads for non-sequential sources and propagates missing frames', async () => {
    const sink = {
      canvases: vi.fn<CanvasSink['canvases']>(),
      getCanvas: vi
        .fn<CanvasSink['getCanvas']>()
        .mockResolvedValueOnce(frame(2))
        .mockResolvedValueOnce(null),
    }
    const reader = createTimelineFrameReader(sink)
    expect((await reader.read(request(2))).opaque).toBe(true)
    await expect(reader.read(request(1))).rejects.toThrow('Frame at 1.500000')
    expect(sink.canvases).not.toHaveBeenCalled()
    await reader.close()
  })
})
