import {
  VideoSampleSink,
  type CanvasSink,
  type InputVideoTrack,
  type VideoSample,
} from 'mediabunny'

import type { TimelineDiffProfile } from './timelineDiffParallel'

// 4K → 640×360 では Mediabunny と同じ順に縮小する。途中で同じ面を
// 読み書きしないようにし、同期描画中の2面だけを A/B で共有する。
export function createUhdScaler(
  willReadFrequently = false,
  profile?: TimelineDiffProfile,
  pack = false,
  batch?: OffscreenCanvasRenderingContext2D | null,
) {
  // Firefoxでは不透明な描画面への描画にMediabunnyの回避処理が必要。
  if (navigator.userAgent.includes('Firefox')) return null
  const large = new OffscreenCanvas(2560, 1440).getContext('2d', { alpha: true })
  const half = new OffscreenCanvas(1280, 720).getContext('2d', { alpha: true })
  if (!large || !half) return null
  large.imageSmoothingQuality = half.imageSmoothingQuality = 'high'
  half.globalCompositeOperation = 'copy'

  const packed = pack
    ? (batch ??
      new OffscreenCanvas(640, 720).getContext('2d', { alpha: false, willReadFrequently }))
    : null
  let packedOffset = 0

  const scale = (
    track: InputVideoTrack,
    fallback: CanvasSink,
    y = 0,
    sparse = false,
  ): Pick<CanvasSink, 'canvases' | 'getCanvas'> => {
    const out =
      packed ?? new OffscreenCanvas(640, 360).getContext('2d', { alpha: false, willReadFrequently })
    if (!out) return fallback
    out.imageSmoothingQuality = 'high'
    // 共有面では描画先以外のもう片側を保持する。
    out.globalCompositeOperation = packed ? 'source-over' : 'copy'
    const samples = new VideoSampleSink(track)
    let disabled = false
    const draw = (frame: VideoSample) => {
      try {
        if (
          frame.rotation ||
          frame.flip ||
          frame.codedWidth !== 3840 ||
          frame.codedHeight !== 2160 ||
          frame.squarePixelWidth !== 3840 ||
          frame.squarePixelHeight !== 2160
        ) {
          disabled = true
          return
        }
        const scaleStart = profile ? performance.now() : 0
        large.clearRect(0, 0, 2560, 1440)
        frame.drawWithFit(large, { fit: 'contain' })
        half.drawImage(large.canvas, 0, 0, 2560, 1440, 0, 0, 1280, 720)
        out.drawImage(half.canvas, 0, 0, 1280, 720, 0, y + packedOffset, 640, 360)
        if (large.isContextLost() || half.isContextLost() || out.isContextLost()) {
          disabled = true
          return
        }
        if (profile) {
          profile.scaleMs += performance.now() - scaleStart
          profile.scaledFrames++
        }
        return { canvas: out.canvas, timestamp: frame.timestamp, duration: frame.duration }
      } finally {
        frame.close()
      }
    }
    return {
      async getCanvas(time, options) {
        if (!disabled && sparse) {
          const frame = await samples.getSample(time, options)
          const result = frame ? draw(frame) : undefined
          if (result) return result
        }
        return fallback.getCanvas(time, options)
      },
      async *canvases(start, end) {
        if (disabled) {
          yield* fallback.canvases(start, end)
          return
        }
        try {
          for await (const frame of samples.samples(start, end)) {
            const result = draw(frame)
            if (!result) return
            yield result
          }
        } catch (error) {
          disabled = true
          throw error
        }
      },
    }
  }
  return Object.assign(scale, {
    packed,
    setPackedOffset(offset: number) {
      packedOffset = offset
    },
  })
}
