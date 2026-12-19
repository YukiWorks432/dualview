import { ALL_FORMATS, BlobSource, CanvasSink, Input } from 'mediabunny'

export interface VideoProbeResult {
  codec: string | null
  duration: number
  width: number
  height: number
  hasAlpha: boolean
  decodable: boolean
  thumbnail?: string
  frameRate?: number
  variableFrameRate?: boolean
  frameTimeResolution?: number
  firstFrameTime?: number
}

let proResRegistration: Promise<void> | null = null

export function ensureProResDecoder(): Promise<void> {
  if (!proResRegistration) {
    proResRegistration = import('@mediabunny/prores')
      .then(({ registerProresDecoder }) => {
        registerProresDecoder()
      })
      .catch((error) => {
        proResRegistration = null
        throw error
      })
  }
  return proResRegistration
}

export async function probeVideoFile(
  file: File,
  signal?: AbortSignal,
  onStage?: (message: string) => void,
): Promise<VideoProbeResult> {
  signal?.throwIfAborted()
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(file),
  })

  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    input.dispose()
  }
  signal?.addEventListener('abort', dispose, { once: true })
  try {
    if (!(await input.canRead())) {
      throw new Error('Unsupported video container')
    }

    signal?.throwIfAborted()
    const track = await input.getPrimaryVideoTrack()
    if (!track) {
      throw new Error('No video track found')
    }

    signal?.throwIfAborted()
    const codec = await track.getCodec()
    signal?.throwIfAborted()
    if (codec === 'prores') {
      onStage?.('ProResデコーダーを準備しています')
      await ensureProResDecoder()
    }

    signal?.throwIfAborted()
    const [width, height, metadataDuration, hasAlpha, decodable] = await Promise.all([
      track.getDisplayWidth(),
      track.getDisplayHeight(),
      track.getDurationFromMetadata(),
      track.canBeTransparent(),
      track.canDecode(),
    ])

    signal?.throwIfAborted()
    const duration =
      metadataDuration !== null && Number.isFinite(metadataDuration) && metadataDuration > 0
        ? metadataDuration
        : await track.computeDuration()

    signal?.throwIfAborted()
    let thumbnail: string | undefined
    if (codec === 'prores' && decodable) {
      onStage?.('最初のフレームを準備しています')
      const sink = new CanvasSink(track, {
        width: 160,
        alpha: hasAlpha,
        poolSize: 1,
      })
      const firstTimestamp = Math.max(0, await track.getFirstTimestamp())
      signal?.throwIfAborted()
      const frame = await sink.getCanvas(firstTimestamp)
      signal?.throwIfAborted()
      if (frame?.canvas instanceof HTMLCanvasElement) {
        thumbnail = frame.canvas.toDataURL('image/jpeg', 0.7)
      }
    }

    const metrics = await track.computeFrameRateMetrics().catch(() => undefined)
    // Without two distinct timestamps, Mediabunny reports the time resolution as a placeholder.
    const frameRate =
      metrics?.underlyingFrameRate ??
      (metrics?.frameRateIsConstant === false ? metrics.bestGuessFrameRate : undefined)
    const [frameTimeResolution, firstVideoTimestamp, firstInputTimestamp] =
      frameRate !== undefined && metrics?.frameRateIsConstant
        ? await Promise.all([
            track.getTimeResolution().catch(() => undefined),
            track.getFirstTimestamp().catch(() => 0),
            codec === 'prores' ? 0 : input.getFirstTimestamp().catch(() => 0),
          ])
        : [undefined, 0, 0]
    signal?.throwIfAborted()
    const hasFrameRate = frameRate !== undefined && Number.isFinite(frameRate) && frameRate > 0

    return {
      codec,
      frameRate: hasFrameRate ? frameRate : undefined,
      frameTimeResolution,
      firstFrameTime: firstVideoTimestamp - Math.max(0, firstInputTimestamp),
      variableFrameRate: hasFrameRate ? metrics?.underlyingFrameRate === null : undefined,
      duration,
      width,
      height,
      hasAlpha,
      decodable,
      thumbnail,
    }
  } finally {
    signal?.removeEventListener('abort', dispose)
    dispose()
  }
}
