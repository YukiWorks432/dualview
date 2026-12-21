import type { CanvasSink } from 'mediabunny'

import type { TimelineClip } from '../../types'
import { calculateMediaTime } from './timeline'
import { findFrameAtMediaTime, type FrameTiming } from './timelineDiff'
import type { TimelineDiffProfile } from './timelineDiffParallel'

const TIMESTAMP_TOLERANCE = 1e-6

// 同じ提示時刻に複数のフレームがあると、順次取得ではどれを使うべきか区別できない。
export function hasDistinctTimestamps(sortedPackets: readonly FrameTiming[]): boolean {
  return sortedPackets.every(
    (packet, index) =>
      index === 0 ||
      packet.timestamp - sortedPackets[index - 1].timestamp > 2 * TIMESTAMP_TOLERANCE,
  )
}

export interface FrameRequest {
  time: number
  timing: FrameTiming
}

export function getFrameRequest(
  clip: TimelineClip,
  frames: readonly FrameTiming[],
  sampleTime: number,
): FrameRequest | null {
  const time = calculateMediaTime(sampleTime, clip)
  if (time === null) return null
  const timing = findFrameAtMediaTime(frames, time)
  return timing ? { time, timing } : null
}

interface FramePixels {
  timing: FrameTiming
  data: Uint8ClampedArray<ArrayBuffer>
  opaque: boolean
}

function get2dContext(canvas: HTMLCanvasElement | OffscreenCanvas) {
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context || !('getImageData' in context)) {
    throw new Error('A 2D canvas context is unavailable in the analysis worker')
  }
  return context
}

function isOpaque(context: ReturnType<typeof get2dContext>): boolean {
  // 現行の型定義は OffscreenCanvas の属性取得を宣言していない。
  const actual = context as typeof context & {
    getContextAttributes?: () => { alpha: boolean }
  }
  return actual.getContextAttributes?.()?.alpha === false
}

// クリップの組ごとに各素材の直近1フレームだけを保持する。
export function createTimelineFrameReader(
  sink: Pick<CanvasSink, 'canvases' | 'getCanvas'>,
  sequentialEnd?: number,
  profile?: TimelineDiffProfile,
  sparse?: ReturnType<CanvasSink['canvasesAtTimestamps']>,
) {
  let sequence: ReturnType<CanvasSink['canvasesAtTimestamps']> | undefined = sparse
  let last: FramePixels | undefined

  async function close() {
    const current = sequence
    sequence = undefined
    last = undefined
    await current?.return()
  }

  async function prepare({ timing, time }: FrameRequest) {
    // 異なるfpsやトリムで片側だけが進む場合、もう一方の画素を再取得しない。
    if (last?.timing === timing) return { pixels: last } as const
    last = undefined

    let result
    if (sequence || sequentialEnd !== undefined) {
      try {
        // 先読みはCanvasSinkの有界キューに任せ、クリップ途中でGOPを読み直さない。
        sequence ??= sink.canvases(time, sequentialEnd)
        const next = await sequence.next()
        // WebCodecsの時刻はマイクロ秒単位。欠落や順序のずれは単発取得で復旧する。
        if (
          !next.done &&
          next.value &&
          Math.abs(next.value.timestamp - timing.timestamp) <= TIMESTAMP_TOLERANCE
        ) {
          result = next.value
        }
      } catch {
        // 連続取得できない場合も、指定時刻での取得を試す。
      }
      if (!result) await close()
    }
    result ??= await sink.getCanvas(time)
    if (!result) throw new Error(`Frame at ${time.toFixed(6)} seconds could not be decoded`)

    return { canvas: result.canvas, timing } as const
  }

  function readPixels(
    prepared: Awaited<ReturnType<typeof prepare>>,
    y = 0,
    height?: number,
  ): FramePixels {
    if (prepared.pixels) return prepared.pixels
    const { canvas, timing } = prepared
    const context = get2dContext(canvas)
    const readbackStart = profile ? performance.now() : 0
    const { data } = context.getImageData(0, y, canvas.width, height ?? canvas.height)
    if (profile) {
      profile.readbackMs += performance.now() - readbackStart
      profile.readbacks++
    }
    last = { timing, data, opaque: isOpaque(context) }
    return last
  }

  function remember(timing: FrameTiming, data: Uint8ClampedArray<ArrayBuffer>, opaque: boolean) {
    last = { timing, data, opaque }
  }

  async function read(request: FrameRequest) {
    return readPixels(await prepare(request))
  }

  async function readUnscaled({ time, timing }: FrameRequest) {
    await close()
    const result = await sink.getCanvas(time)
    if (!result) throw new Error('Frame could not be read after losing the shared canvas')
    return readPixels({ canvas: result.canvas, timing })
  }

  return { read, prepare, readPixels, readUnscaled, remember, close }
}
