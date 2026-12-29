import {
  VideoSampleSink,
  type CanvasSink,
  type InputVideoTrack,
  type VideoSample,
} from 'mediabunny'

import type { TimelineDiffProfile } from './timelineDiffParallel'

export function isSupportedHevcScaleDepth(description?: AllowSharedBufferSource): boolean {
  if (!description) return false
  const bytes = ArrayBuffer.isView(description)
    ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
    : new Uint8Array(description)
  // ISO/IEC 14496-15 の HEVCDecoderConfigurationRecord。値は8ビットとの差。
  if (bytes.length < 23 || bytes[0] !== 1) return false
  const luma = bytes[17] & 7
  const chroma = bytes[18] & 7
  return luma === chroma && (luma === 0 || luma === 2)
}

// Mediabunny と同じ順に縮小し、中間面は同期描画中だけ A/B で共有する。
export function createTimelineDiffScaler(
  sourceWidth: number,
  height: number,
  willReadFrequently = false,
  profile?: TimelineDiffProfile,
  pack = false,
  batch?: OffscreenCanvasRenderingContext2D | null,
  softwareOverview = false,
) {
  // Firefoxでは不透明な描画面への描画にMediabunnyの回避処理が必要。
  if (navigator.userAgent.includes('Firefox')) return null
  const large = new OffscreenCanvas(2560, height * 4).getContext('2d', { alpha: true })
  const half = new OffscreenCanvas(1280, height * 2).getContext('2d', { alpha: true })
  if (!large || !half) return null
  large.imageSmoothingQuality = half.imageSmoothingQuality = 'high'
  half.globalCompositeOperation = 'copy'

  const packed = pack
    ? (batch ??
      new OffscreenCanvas(640, height * 2).getContext('2d', { alpha: false, willReadFrequently }))
    : null
  let packedOffset = 0

  const scale = (
    track: InputVideoTrack,
    fallback: CanvasSink,
    y = 0,
  ): Pick<CanvasSink, 'canvases' | 'getCanvas' | 'canvasesAtTimestamps'> => {
    const out =
      packed ??
      new OffscreenCanvas(640, height).getContext('2d', { alpha: false, willReadFrequently })
    if (!out) return fallback
    out.imageSmoothingQuality = 'high'
    // 共有面では描画先以外のもう片側を保持する。
    out.globalCompositeOperation = packed ? 'source-over' : 'copy'
    const samples = new VideoSampleSink(
      track,
      softwareOverview ? { hardwareAcceleration: 'prefer-software' } : undefined,
    )
    let disabled = false
    const draw = (frame: VideoSample) => {
      try {
        if (
          frame.rotation ||
          frame.flip ||
          frame.hasAlpha ||
          frame.codedWidth !== sourceWidth ||
          frame.codedHeight !== 2160 ||
          frame.squarePixelWidth !== sourceWidth ||
          frame.squarePixelHeight !== 2160
        ) {
          disabled = true
          return
        }
        const scaleStart = profile ? performance.now() : 0
        large.clearRect(0, 0, 2560, height * 4)
        frame.drawWithFit(large, { fit: 'contain' })
        half.drawImage(large.canvas, 0, 0, 1280, height * 2)
        // DCI は縮小先との縦横比がわずかに異なる。端の透明な画素を前の組と合成しない。
        if (packed && sourceWidth === 4096) out.clearRect(0, y + packedOffset, 640, height)
        out.drawImage(half.canvas, 0, y + packedOffset, 640, height)
        if (large.isContextLost() || half.isContextLost() || out.isContextLost()) {
          disabled = true
          return
        }
        if (profile) {
          profile.scaleMs += performance.now() - scaleStart
          profile.scaledFrames++
        }
        return { canvas: out.canvas, timestamp: frame.timestamp, duration: frame.duration }
      } catch {
        disabled = true
      } finally {
        frame.close()
      }
    }
    return {
      getCanvas: fallback.getCanvas.bind(fallback),
      async *canvasesAtTimestamps(times, options) {
        for await (const frame of samples.samplesAtTimestamps(times, options)) {
          const result = frame && draw(frame)
          if (!result) return
          yield result
        }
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
