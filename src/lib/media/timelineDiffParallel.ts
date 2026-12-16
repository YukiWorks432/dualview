import type { MediaType, TimelineClip } from '../../types'
import type { FrameTiming, TimelineDiffFrameScore } from './timelineDiff'

export interface TimelineDiffSource {
  id: string
  type: MediaType
  file: File
  hasAlpha: boolean
}

export interface TimelineDiffRequest {
  parallel: boolean
  duration: number
  clipsA: TimelineClip[]
  clipsB: TimelineClip[]
  sources: TimelineDiffSource[]
  colorThreshold: number
  resolution: 'standard' | 'detailed'
}

export interface SourceMetadata {
  frames: FrameTiming[]
  displayWidth: number
  displayHeight: number
  orderedRead: boolean
  avcKeyTimes?: Set<number>
  unsupportedReason?: string
}

export interface TailRequest {
  type: 'tail'
  jobId: string
  input: TimelineDiffRequest
  metadata: Map<string, SourceMetadata>
  eventTimes: number[]
  startIndex: number
}

export type TimelineDiffWorkerResponse =
  | {
      type: 'progress'
      jobId: string
      completedFrames: number
      totalFrames: number
      frames: TimelineDiffFrameScore[]
    }
  | {
      type: 'finished'
      jobId: string
      status: 'complete' | 'partial' | 'unsupported' | 'error'
      message?: string
    }

// 時刻列が一致する等速・順方向の動画だけを分割する。
// 比較時刻は分割後も元の時刻列から取り、端数やクリップIDを変えない。
export function findTimelineDiffSplit(
  request: TimelineDiffRequest,
  metadata: Map<string, SourceMetadata>,
  times: readonly number[],
): number | null {
  const { clipsA, clipsB, resolution, duration } = request
  if (
    !request.parallel ||
    resolution !== 'standard' ||
    duration < 10 ||
    clipsA.length !== 1 ||
    clipsB.length !== 1
  ) {
    return null
  }

  const a = metadata.get(clipsA[0].mediaId)
  const b = metadata.get(clipsB[0].mediaId)
  if (!a?.avcKeyTimes || !b?.avcKeyTimes || !a.orderedRead || !b.orderedRead) return null

  const count = times.length - 1
  if (count < 2 || a.frames.length !== count || b.frames.length !== count) return null
  for (const clip of [clipsA[0], clipsB[0]]) {
    if (
      clip.reverse ||
      (clip.speed ?? 1) !== 1 ||
      clip.startTime !== 0 ||
      clip.inPoint !== 0 ||
      clip.outPoint !== duration ||
      clip.endTime !== duration
    )
      return null
  }

  // 素材の欠落、可変フレームレート、時刻ずれは従来の連続走査へ戻す。
  const step = duration / count
  let best: number | null = null
  for (let i = 0; i < count; i++) {
    const frame = a.frames[i]
    if (
      Math.abs(frame.timestamp - i * step) > 1e-6 ||
      Math.abs(frame.timestamp - times[i]) > 1e-7 ||
      frame.timestamp !== b.frames[i].timestamp ||
      Math.abs(frame.duration - step) > 1e-6 ||
      Math.abs(b.frames[i].duration - step) > 1e-6
    )
      return null

    if (i < count / 3 || i > (2 * count) / 3) continue
    if (best !== null && Math.abs(i - count / 2) >= Math.abs(best - count / 2)) continue
    if (a.avcKeyTimes.has(frame.timestamp) && b.avcKeyTimes.has(frame.timestamp)) best = i
  }
  return best
}

// 後半が先に進んでも画素は渡さず、前半が追いつくまで評価値だけを保留する。
// 起動失敗やデコーダー不足では、確定していない区間を親が引き取る。
export function startTimelineDiffTail(request: TailRequest, signal: AbortSignal) {
  const worker = new Worker(self.location.href, { type: 'module' })
  let closed = false
  let received = request.startIndex
  let pending: TimelineDiffFrameScore[] = []
  let offset = 0
  let wake: (() => void) | undefined

  function stop() {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', stop)
    worker.terminate()
    wake?.()
  }

  worker.onmessage = ({ data }: MessageEvent<TimelineDiffWorkerResponse>) => {
    if (closed || data.jobId !== request.jobId) return
    if (
      data.type === 'finished' ||
      data.completedFrames !== received + data.frames.length ||
      data.frames.some((frame) => frame.status !== 'compared')
    ) {
      stop()
      return
    }
    received = data.completedFrames
    pending.push(...data.frames)
    wake?.()
  }
  worker.onerror = (event) => {
    event.preventDefault()
    stop()
  }
  worker.onmessageerror = stop
  signal.addEventListener('abort', stop)
  try {
    worker.postMessage(request)
  } catch {
    stop()
  }

  async function take() {
    if (!closed && !pending.length) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(stop, 5000)
        wake = () => {
          clearTimeout(timer)
          wake = undefined
          resolve()
        }
      })
    }
    const frames = pending.slice(offset, offset + 1024)
    offset += frames.length
    if (offset === pending.length) {
      pending = []
      offset = 0
    }
    return frames
  }
  return { stop, take }
}
