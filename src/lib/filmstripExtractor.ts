/**
 * Filmstrip Frame Extractor (FILMSTRIP-001)
 *
 * Extracts multiple frames from videos as thumbnails for timeline preview.
 * Runs extraction in the main thread but with requestIdleCallback for performance.
 */

export interface FilmstripFrame {
  time: number // Time in seconds
  dataUrl: string // Base64 thumbnail
}

export interface FilmstripData {
  mediaId: string
  duration: number
  frames: FilmstripFrame[]
  frameInterval: number // Seconds between frames
}

interface Extraction {
  mediaId: string
  controller: AbortController
  promise: Promise<FilmstripData | null>
  result?: FilmstripData | null
}

// 表示の再描画から独立した要求。失敗も完了として保持し、無限再試行を避ける。
const extractions = new Map<string, Extraction>()
const MAX_CACHE_SIZE = 50
const fileIds = new WeakMap<File, number>()
let nextFileId = 0
let extractionRunning = false
const waitingExtractions = new Set<() => void>()

function fileIdentity(file?: File): number {
  if (!file) return 0
  let id = fileIds.get(file)
  if (id === undefined) {
    id = ++nextFileId
    fileIds.set(file, id)
  }
  return id
}

function trimCompletedCache(): void {
  const completed = [...extractions].filter(([, entry]) => entry.result !== undefined)
  for (const [key] of completed.slice(0, Math.max(0, completed.length - MAX_CACHE_SIZE))) {
    extractions.delete(key)
  }
}

/**
 * Configuration for filmstrip extraction
 */
export interface FilmstripConfig {
  frameInterval?: number // Seconds between frames (default: 1)
  thumbnailWidth?: number // Width of each thumbnail (default: 80)
  thumbnailHeight?: number // Height of each thumbnail (default: 45)
  maxFrames?: number // Maximum frames to extract (default: 100)
}

const DEFAULT_CONFIG: Required<FilmstripConfig> = {
  frameInterval: 1,
  thumbnailWidth: 80,
  thumbnailHeight: 45,
  maxFrames: 100,
}

/**
 * Extract filmstrip frames from a video
 */
export function extractFilmstrip(
  mediaId: string,
  videoUrl: string,
  duration: number,
  config: FilmstripConfig = {},
  file?: File,
): Promise<FilmstripData | null> {
  const cfg = {
    frameInterval: config.frameInterval ?? DEFAULT_CONFIG.frameInterval,
    thumbnailWidth: config.thumbnailWidth ?? DEFAULT_CONFIG.thumbnailWidth,
    thumbnailHeight: config.thumbnailHeight ?? DEFAULT_CONFIG.thumbnailHeight,
    maxFrames: config.maxFrames ?? DEFAULT_CONFIG.maxFrames,
  }
  const key = JSON.stringify([mediaId, fileIdentity(file), videoUrl, duration, cfg])
  const existing = extractions.get(key)
  if (existing) {
    extractions.delete(key)
    extractions.set(key, existing)
    return existing.promise
  }

  const controller = new AbortController()
  const entry: Extraction = {
    mediaId,
    controller,
    promise: Promise.resolve(null),
  }
  extractions.set(key, entry)
  entry.promise = queueExtraction(controller.signal, () =>
    performExtraction(mediaId, videoUrl, duration, cfg, controller.signal, file),
  )
    .catch((error) => {
      console.warn('Failed to extract filmstrip:', error)
      return null
    })
    .then((result) => {
      if (controller.signal.aborted || extractions.get(key) !== entry) return null
      entry.result = result
      trimCompletedCache()
      return result
    })
  return entry.promise
}

function queueExtraction(
  signal: AbortSignal,
  extract: () => Promise<FilmstripData | null>,
): Promise<FilmstripData | null> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      waitingExtractions.delete(start)
      resolve(null)
    }
    const start = () => {
      waitingExtractions.delete(start)
      signal.removeEventListener('abort', cancel)
      extractionRunning = true
      void extract()
        .then(resolve, reject)
        .finally(() => {
          extractionRunning = false
          waitingExtractions.values().next().value?.()
        })
    }
    // 抽出用の動画デコーダーを1本に絞る。待機中は抽出の制限時間を消費しない。
    if (extractionRunning) {
      waitingExtractions.add(start)
      signal.addEventListener('abort', cancel, { once: true })
    } else {
      start()
    }
  })
}

/**
 * Perform the actual frame extraction
 */
async function performExtraction(
  mediaId: string,
  videoUrl: string,
  duration: number,
  config: Required<FilmstripConfig>,
  signal: AbortSignal,
  file?: File,
): Promise<FilmstripData | null> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(null)
      return
    }
    const video = document.createElement('video')
    video.crossOrigin = 'anonymous'
    video.preload = 'metadata'
    video.muted = true

    const frames: FilmstripFrame[] = []
    let input: import('mediabunny').Input | null = null
    let waitForPresentation = false
    let frameCallback: number | null = null
    let seekComplete = false
    let currentFrame = 0
    let isResolved = false
    let idleId: number | null = null
    let nextFrameTimeout: ReturnType<typeof setTimeout> | null = null
    let seekYieldUntil: number | null = null
    let timeoutId: ReturnType<typeof setTimeout> | null = null

    // Cleanup function to properly release resources
    const cleanup = () => {
      input?.dispose()
      if (frameCallback !== null) video.cancelVideoFrameCallback(frameCallback)
      video.removeEventListener('loadedmetadata', handleLoadedMetadata)
      video.removeEventListener('seeked', handleSeeked)
      video.removeEventListener('error', handleError)
      signal.removeEventListener('abort', handleAbort)
      if (idleId !== null) window.cancelIdleCallback(idleId)
      if (nextFrameTimeout !== null) clearTimeout(nextFrameTimeout)
      video.removeAttribute('src')
      video.load() // Force release
      if (timeoutId) {
        clearTimeout(timeoutId)
        timeoutId = null
      }
    }

    const resolveOnce = (result: FilmstripData | null) => {
      if (isResolved) return
      isResolved = true
      cleanup()
      resolve(result)
    }

    const handleAbort = () => resolveOnce(null)

    // Calculate frame times
    const frameCount = Math.min(Math.ceil(duration / config.frameInterval), config.maxFrames)
    const frameTimes: number[] = []
    for (let i = 0; i < frameCount; i++) {
      frameTimes.push(i * config.frameInterval)
    }

    const captureFrame = () => {
      if (isResolved) return

      if (currentFrame >= frameTimes.length) {
        // All frames captured
        resolveOnce({
          mediaId,
          duration,
          frames,
          frameInterval: config.frameInterval,
        })
        return
      }

      if (import.meta.env.VITE_FILMSTRIP_SEEK_YIELD === '1') {
        const now = performance.now()
        const seeking = Array.from(
          document.querySelectorAll<HTMLVideoElement>('video[data-track]'),
        ).some((preview) => preview.seeking)
        if (seeking) {
          seekYieldUntil ??= now + 150
          if (now < seekYieldUntil) {
            nextFrameTimeout = setTimeout(captureFrame, 16)
            return
          }
        }
        seekYieldUntil = null
      }
      // 4K AVCではシーク完了後にも直前の画像が残る。表示通知が先に届く場合もある。
      seekComplete = false
      if (waitForPresentation) {
        frameCallback = video.requestVideoFrameCallback(() => {
          frameCallback = null
          if (seekComplete) drawFrame()
        })
      }
      video.currentTime = frameTimes[currentFrame]
    }

    const handleSeeked = () => {
      seekComplete = true
      if (frameCallback === null) drawFrame()
    }

    const drawFrame = () => {
      if (isResolved) return

      try {
        const canvas = document.createElement('canvas')
        canvas.width = config.thumbnailWidth
        canvas.height = config.thumbnailHeight
        const ctx = canvas.getContext('2d')

        if (ctx) {
          // Draw frame to canvas
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
          const dataUrl = canvas.toDataURL('image/jpeg', 0.6)

          frames.push({
            time: frameTimes[currentFrame],
            dataUrl,
          })
        }

        currentFrame++

        // Use requestIdleCallback for next frame if available, otherwise setTimeout
        if ('requestIdleCallback' in window) {
          idleId = window.requestIdleCallback(captureFrame, { timeout: 100 })
        } else {
          nextFrameTimeout = setTimeout(captureFrame, 10)
        }
      } catch (error) {
        console.warn('Failed to capture frame:', error)
        currentFrame++
        if (currentFrame < frameTimes.length) {
          captureFrame()
        } else {
          // Return what we have so far
          resolveOnce(
            frames.length > 0
              ? {
                  mediaId,
                  duration,
                  frames,
                  frameInterval: config.frameInterval,
                }
              : null,
          )
        }
      }
    }

    // 4K AVC を1枚ずつシークすると、再生用デコーダーが長時間待たされる。
    // 抽出時刻をまとめて渡し、途中までしか取れなければ残りを動画要素で取得する。
    const readInOrder = async (source: File) => {
      const { Input, ALL_FORMATS, BlobSource, VideoSampleSink } = await import('mediabunny')
      if (isResolved) return
      input = new Input({ formats: ALL_FORMATS, source: new BlobSource(source) })
      const track = await input.getPrimaryVideoTrack()
      if (!track || (await track.getCodec()) !== 'avc' || isResolved) return
      waitForPresentation = typeof video.requestVideoFrameCallback === 'function'
      const sink = new VideoSampleSink(track, { hardwareAcceleration: 'prefer-software' })
      const canvas = document.createElement('canvas')
      canvas.width = config.thumbnailWidth
      canvas.height = config.thumbnailHeight
      const context = canvas.getContext('2d')
      if (!context) return
      for await (const frame of sink.samplesAtTimestamps(frameTimes)) {
        if (!frame) break
        try {
          if (isResolved) break
          frame.draw(context, 0, 0, canvas.width, canvas.height)
          frames.push({
            time: frameTimes[currentFrame],
            dataUrl: canvas.toDataURL('image/jpeg', 0.6),
          })
          currentFrame++
        } finally {
          frame.close()
        }
      }
    }

    const handleLoadedMetadata = async () => {
      if (
        file &&
        duration >= 60 &&
        video.videoHeight === 2160 &&
        (video.videoWidth === 3840 || video.videoWidth === 4096) &&
        typeof VideoDecoder !== 'undefined'
      ) {
        try {
          await readInOrder(file)
        } catch {
          // 抽出方法を切り替えても取得済み画像と30秒の制限時間を引き継ぐ。
        }
        if (isResolved) return
        input?.dispose()
        input = null
      }
      video.addEventListener('seeked', handleSeeked)
      captureFrame()
    }

    const handleError = () => {
      console.warn('Failed to load video for filmstrip extraction')
      resolveOnce(null)
    }

    video.addEventListener('loadedmetadata', handleLoadedMetadata)
    video.addEventListener('error', handleError)
    signal.addEventListener('abort', handleAbort, { once: true })
    if (signal.aborted) {
      handleAbort()
      return
    }

    // Timeout fallback - resolve with partial results or null
    timeoutId = setTimeout(() => {
      if (!isResolved) {
        console.warn('Filmstrip extraction timed out')
        resolveOnce(
          frames.length > 0
            ? {
                mediaId,
                duration,
                frames,
                frameInterval: config.frameInterval,
              }
            : null,
        )
      }
    }, 30000) // 30 second timeout
    video.src = videoUrl
  })
}

/**
 * 素材の直近の成功結果を診断用に取得する
 */
export function getCachedFilmstrip(mediaId: string): FilmstripData | null {
  // 診断用。抽出時の再利用判定は必ず実ファイル・URL・設定も照合する。
  const entries = [...extractions.values()].reverse()
  return entries.find((entry) => entry.mediaId === mediaId && entry.result)?.result ?? null
}

export function clearFilmstripCache(mediaId: string): void {
  for (const [key, entry] of extractions) {
    if (entry.mediaId !== mediaId) continue
    extractions.delete(key)
    entry.controller.abort()
  }
}

export function clearAllFilmstripCache(): void {
  for (const entry of extractions.values()) entry.controller.abort()
  extractions.clear()
}

/**
 * Get frames visible in a time range
 */
export function getVisibleFrames(
  filmstrip: FilmstripData,
  startTime: number,
  endTime: number,
  inPoint: number = 0,
): FilmstripFrame[] {
  // Adjust for clip's in-point
  const adjustedStart = startTime + inPoint
  const adjustedEnd = endTime + inPoint

  return filmstrip.frames.filter(
    (frame) => frame.time >= adjustedStart && frame.time <= adjustedEnd,
  )
}

/**
 * Calculate how many frames should be shown based on clip width
 */
export function calculateVisibleFrameCount(
  clipWidth: number,
  thumbnailWidth: number = DEFAULT_CONFIG.thumbnailWidth,
): number {
  return Math.max(1, Math.floor(clipWidth / thumbnailWidth))
}
