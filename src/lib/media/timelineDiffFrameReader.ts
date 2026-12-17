import type { CanvasSink } from 'mediabunny'

import type { FrameTiming } from './timelineDiff'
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

interface FramePixels {
  timing: FrameTiming
  data: Uint8ClampedArray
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
) {
  let sequence: ReturnType<CanvasSink['canvases']> | undefined
  let last: FramePixels | undefined

  async function close() {
    const current = sequence
    sequence = undefined
    last = undefined
    await current?.return()
  }

  async function read({ timing, time }: FrameRequest): Promise<FramePixels> {
    // 異なるfpsやトリムで片側だけが進む場合、もう一方の画素を再取得しない。
    if (last?.timing === timing) return last
    last = undefined

    let result
    if (sequentialEnd !== undefined) {
      try {
        // 先読みはCanvasSinkの有界キューに任せ、クリップ途中でGOPを読み直さない。
        sequence ??= sink.canvases(time, sequentialEnd)
        const next = await sequence.next()
        // WebCodecsの時刻はマイクロ秒単位。欠落や順序のずれは単発取得で復旧する。
        if (
          !next.done &&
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

    const { canvas } = result
    const context = get2dContext(canvas)
    const readbackStart = profile ? performance.now() : 0
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height)
    if (profile) {
      profile.readbackMs += performance.now() - readbackStart
      profile.readbacks++
    }
    last = { timing, data, opaque: isOpaque(context) }
    return last
  }

  return { read, close }
}
