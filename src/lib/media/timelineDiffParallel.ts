import type { MediaType, TimelineClip } from '../../types'
import type { FrameTiming, TimelineDiffFrameInterval, TimelineDiffFrameScore } from './timelineDiff'

export interface TimelineDiffSource {
  id: string
  type: MediaType
  file: File
  hasAlpha: boolean
}

export interface TimelineDiffRequest {
  parallel: boolean
  separateScale?: boolean
  frequentReadback?: boolean
  readback?: 'individual' | 'paired' | 'packed'
  readbackBatchSize?: number
  previewTail?: boolean
  diagnosticThreeWay?: boolean
  balanceResume?: boolean
  profile?: boolean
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

export interface TimelineDiffRange {
  startIndex: number
  frames: TimelineDiffFrameScore[]
}

export function unconfirmedTimelineDiffFrames(
  preview: Record<number, TimelineDiffRange>,
  completedFrames: number,
): TimelineDiffFrameScore[] {
  return Object.values(preview).flatMap(({ startIndex, frames }) =>
    frames.slice(Math.max(0, completedFrames - startIndex)),
  )
}

export interface ResumePoint {
  savedTail?: TimelineDiffRange
  intervals: TimelineDiffFrameInterval[]
  totalFrames: number
}

export interface TailRequest {
  type: 'tail'
  jobId: string
  input: TimelineDiffRequest
  metadata: Map<string, SourceMetadata>
  eventTimes: number[]
  startIndex: number
  endIndex?: number
}

export interface TimelineDiffProfile {
  metadataMs: number
  frameWaitMs: number
  scaleMs: number
  scaledFrames: number
  readbackMs: number
  readbacks: number
  compareMs: number
  tailWaitMs: number
}

export type TimelineDiffWorkerResponse =
  | {
      type: 'progress'
      jobId: string
      completedFrames: number
      totalFrames: number
      frames: TimelineDiffFrameScore[]
      workerTime?: number
    }
  | {
      type: 'preview'
      jobId: string
      partition: number
      range: TimelineDiffRange | null
    }
  | {
      type: 'finished'
      jobId: string
      status: 'complete' | 'partial' | 'unsupported' | 'error' | 'stale'
      resumable?: boolean
      splitIndex?: number
      secondSplitIndex?: number
      profile?: TimelineDiffProfile[]
      tailFrames?: number
      reusedFrames?: number
      savedTail?: TimelineDiffRange
      fallback?: { reason: string; index: number }
      message?: string
    }

// 再開と並列処理は同じ時刻列を持つ等速・順方向の動画に限る。
// 比較時刻は分割後も元の時刻列から取り、端数やクリップIDを変えない。
export function planTimelineDiff(
  request: TimelineDiffRequest,
  metadata: Map<string, SourceMetadata>,
  times: readonly number[],
  firstIndex = 0,
): { split: number | null; secondSplit?: number } | null {
  const { clipsA, clipsB, resolution, duration } = request
  if (resolution !== 'standard' || clipsA.length !== 1 || clipsB.length !== 1) {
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
  const rangeStart = request.balanceResume && duration - times[firstIndex] >= 10 ? firstIndex : 0
  const remaining = count - rangeStart
  const middle = rangeStart + remaining / 2
  const triple = request.diagnosticThreeWay && firstIndex === 0 && duration >= 30
  let firstThird: number | null = null
  let secondThird: number | null = null
  let common: number | null = null
  let staggered: number | null = null
  let keyA = -Infinity
  let keyB = -Infinity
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

    if (!request.parallel || duration - times[rangeStart] < 10) continue
    const isKeyA = a.avcKeyTimes.has(frame.timestamp)
    const isKeyB = b.avcKeyTimes.has(frame.timestamp)
    if (isKeyA) keyA = frame.timestamp
    if (isKeyB) keyB = frame.timestamp
    if (triple && isKeyA && isKeyB) {
      if (
        i >= count / 4 &&
        i <= (5 * count) / 12 &&
        (firstThird === null || Math.abs(i - count / 3) < Math.abs(firstThird - count / 3))
      ) {
        firstThird = i
      }
      if (
        i >= (7 * count) / 12 &&
        i <= (3 * count) / 4 &&
        (secondThird === null ||
          Math.abs(i - (2 * count) / 3) < Math.abs(secondThird - (2 * count) / 3))
      ) {
        secondThird = i
      }
    }
    if (i < rangeStart + remaining / 3 || i > rangeStart + (2 * remaining) / 3) continue

    // 共通キーを優先し、ない場合だけ片側の先行デコードを1秒まで許す。
    const distance = Math.abs(i - middle)
    if (isKeyA && isKeyB) {
      if (common === null || distance < Math.abs(common - middle)) common = i
    } else if ((isKeyA || isKeyB) && Math.abs(keyA - keyB) <= 1) {
      if (staggered === null || distance < Math.abs(staggered - middle)) staggered = i
    }
  }
  return firstThird !== null && secondThird !== null
    ? { split: firstThird, secondSplit: secondThird }
    : { split: common ?? staggered }
}

export function matchesResumePoint(resume: ResumePoint, times: readonly number[]): boolean {
  return (
    resume.totalFrames === times.length - 1 &&
    resume.intervals.length > 0 &&
    resume.intervals.length < resume.totalFrames &&
    resume.intervals.every(
      (frame, i) => frame.startTime === times[i] && frame.endTime === times[i + 1],
    )
  )
}

// 後半が先に進んでも画素は渡さず、前半が追いつくまで評価値だけを保留する。
// 起動失敗やデコーダー不足では、確定していない区間を親が引き取る。
export function startTimelineDiffTail(
  request: TailRequest,
  signal: AbortSignal,
  onPreview?: (range: TimelineDiffRange | null) => void,
) {
  const worker = new Worker(self.location.href, { type: 'module' })
  let closed = false
  let received = request.startIndex
  let pending: TimelineDiffFrameScore[] = []
  let offset = 0
  let wake: (() => void) | undefined

  let failure: string | undefined
  let profile: TimelineDiffProfile[] | undefined

  function stop() {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', stop)
    worker.terminate()
    wake?.()
  }

  function fail(reason: string) {
    failure = reason
    onPreview?.(null)
    stop()
  }

  worker.onmessage = ({ data }: MessageEvent<TimelineDiffWorkerResponse>) => {
    if (closed || data.jobId !== request.jobId) return
    if (data.type === 'finished') {
      profile = data.profile
      if (data.status !== 'complete') fail(data.status)
      else stop()
      return
    }
    if (
      data.type !== 'progress' ||
      data.totalFrames !== request.eventTimes.length - 1 ||
      data.completedFrames > (request.endIndex ?? request.eventTimes.length - 1) ||
      data.completedFrames !== received + data.frames.length ||
      data.frames.some(
        (frame, i) =>
          frame.status !== 'compared' ||
          frame.startTime !== request.eventTimes[received + i] ||
          frame.endTime !== request.eventTimes[received + i + 1],
      )
    ) {
      fail('invalid-progress')
      return
    }
    onPreview?.({ startIndex: received, frames: data.frames })
    received = data.completedFrames
    pending.push(...data.frames)
    wake?.()
  }
  worker.onerror = (event) => {
    event.preventDefault()
    fail('worker-error')
  }
  worker.onmessageerror = () => fail('message-error')
  signal.addEventListener('abort', stop)
  try {
    worker.postMessage(request)
  } catch {
    fail('startup')
  }

  async function take() {
    if (!closed && !pending.length) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => fail('timeout'), 5000)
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
  return {
    stop,
    take,
    get savedRange(): TimelineDiffRange | undefined {
      if (failure || offset === pending.length) return undefined
      return {
        startIndex: received - pending.length + offset,
        frames: pending.slice(offset),
      }
    },
    get profile() {
      return profile
    },
    get failure() {
      return failure
    },
  }
}
