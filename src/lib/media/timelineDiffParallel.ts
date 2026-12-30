import type { MediaType, TimelineClip } from '../../types'
import type { FrameTiming, TimelineDiffFrameInterval, TimelineDiffFrameScore } from './timelineDiff'
import type { TimelineDiffThumbnail } from './timelineDiffThumbnails'

export const TIMELINE_DIFF_PREVIEW_GRACE_MS = 350
const TAIL_TIMEOUT_MS = 5000

export interface TimelineDiffSource {
  id: string
  type: MediaType
  file: File
  hasAlpha: boolean
}

export interface TimelineDiffRequest {
  parallel: boolean
  overview?: boolean
  separateScale?: boolean
  frequentReadback?: boolean
  readback?: 'individual' | 'paired' | 'packed'
  readbackBatchSize?: number
  diagnosticThreeWay?: boolean
  balanceResume?: boolean
  profile?: boolean
  priority?: TimelineDiffPriority
  previewPriority?: 'avc' | 'prores'
  duration: number
  clipsA: TimelineClip[]
  clipsB: TimelineClip[]
  sources: TimelineDiffSource[]
  colorThreshold: number
  thumbnailAreaThreshold?: number
  resolution: 'standard' | 'detailed'
}

export interface TimelineDiffPriority {
  time: number
  endTime?: number
}

export interface SourceMetadata {
  frames: FrameTiming[]
  displayWidth: number
  displayHeight: number
  orderedRead: boolean
  scaleFormat?: 'uhd-avc' | 'dci-avc' | 'uhd-hevc'
  proResPacketSizes?: Map<number, number>
  parallelKeys?: { codec: 'avc' | 'prores'; times: Set<number> }
  overviewDecodeCosts?: Map<number, number>
  unsupportedReason?: string
}

export interface IndexRange {
  startIndex: number
  endIndex: number
}

export interface TimelineDiffRange {
  startIndex: number
  frames: TimelineDiffFrameScore[]
  thumbnails?: { colorThreshold: number; entries: TimelineDiffThumbnail[] }
}

export interface ResumePoint {
  ranges: { startIndex: number; intervals: TimelineDiffFrameInterval[] }[]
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
  verifyKeyAt?: number
}

export function findTimelineDiffPriorityRange(
  priority: TimelineDiffPriority,
  request: TimelineDiffRequest,
  metadata: Map<string, SourceMetadata>,
  times: readonly number[],
  finished: Uint8Array,
  parentIndex: number,
): (IndexRange & { keyTime: number }) | undefined {
  const next = times.findIndex((time) => time > priority.time)
  let index = Math.max(parentIndex, next < 0 ? finished.length - 1 : next - 1)
  if (priority.endTime !== undefined) index = finished.indexOf(0, index)
  if (index <= parentIndex || finished[index] || times[index] >= (priority.endTime ?? Infinity))
    return

  // planTimelineDiff がフレーム時刻の対応を確認済み。キー検索は元の提示時刻を使う。
  const a = metadata.get(request.clipsA[0].mediaId)!
  const keysB = metadata.get(request.clipsB[0].mediaId)!.parallelKeys!.times
  const keysA = a.parallelKeys!.times
  let keyA = -Infinity
  let keyB = -Infinity
  let keyIndex = -1
  let startIndex = 0
  for (let i = 0; i <= index; i++) {
    const time = a.frames[i].timestamp
    const isKeyA = keysA.has(time)
    const isKeyB = keysB.has(time)
    if (isKeyA) keyA = time
    if (isKeyB) keyB = time
    if ((isKeyA || isKeyB) && Math.abs(keyA - keyB) <= 1) keyIndex = i
    if (finished[i]) startIndex = i + 1
  }
  if (keyIndex <= parentIndex) return
  const endIndex = finished.indexOf(1, index)
  return {
    startIndex: Math.max(keyIndex, startIndex),
    endIndex: endIndex < 0 ? finished.length : endIndex,
    keyTime: a.frames[keyIndex].timestamp,
  }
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
      type: 'overview'
      jobId: string
      index: number
      frame: TimelineDiffFrameScore
      thumbnails?: TimelineDiffRange['thumbnails']
    }
  | {
      type: 'progress'
      jobId: string
      totalFrames: number
      range: TimelineDiffRange
      worker?: number
    }
  | {
      type: 'finished'
      jobId: string
      status: 'complete' | 'partial' | 'unsupported' | 'error' | 'stale'
      overviewMs?: number
      resumable?: boolean
      splitIndex?: number
      priorityStartIndex?: number
      secondSplitIndex?: number
      profile?: TimelineDiffProfile[]
      tailFrames?: number
      reusedFrames?: number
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
  if (
    !a?.parallelKeys ||
    !b?.parallelKeys ||
    a.parallelKeys.codec !== b.parallelKeys.codec ||
    !a.orderedRead ||
    !b.orderedRead
  )
    return null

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
    const isKeyA = a.parallelKeys.times.has(frame.timestamp)
    const isKeyB = b.parallelKeys.times.has(frame.timestamp)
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
  if (resume.totalFrames !== times.length - 1 || !resume.ranges.length) return false
  let end = 0
  let count = 0
  for (const { startIndex, intervals } of resume.ranges) {
    if (startIndex < end || !intervals.length) return false
    if (
      !intervals.every(
        (frame, i) =>
          frame.startTime === times[startIndex + i] && frame.endTime === times[startIndex + i + 1],
      )
    )
      return false
    end = startIndex + intervals.length
    count += intervals.length
  }
  return count < resume.totalFrames
}

// 子Workerの検証済み区間はその場で確定する。途中で失敗しても、未通知の区間だけを親が引き取る。
export function startTimelineDiffTail(
  request: TailRequest,
  signal: AbortSignal,
  onFrames: (range: TimelineDiffRange) => void,
) {
  const worker = new Worker(self.location.href, { type: 'module' })
  const endIndex = request.endIndex ?? request.eventTimes.length - 1
  let closed = false
  let received = request.startIndex
  let wake: (() => void) | undefined
  let timeoutMs = TAIL_TIMEOUT_MS
  let waitingSince: number | undefined
  let previewPaused = false
  let failure: string | undefined
  let profile: TimelineDiffProfile[] | undefined

  function stop() {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', cancel)
    worker.terminate()
    wake?.()
  }

  function fail(reason: string) {
    failure = reason
    stop()
  }

  function resetTimeout() {
    timeoutMs = TAIL_TIMEOUT_MS
    waitingSince = undefined
  }

  function cancel() {
    worker.postMessage({ type: 'cancel', jobId: request.jobId })
    previewPaused = false
    resetTimeout()
    wake?.()
  }

  worker.onmessage = ({ data }: MessageEvent<TimelineDiffWorkerResponse>) => {
    if (closed || data.jobId !== request.jobId) return
    if (data.type === 'finished') {
      profile = data.profile
      if (data.status !== 'complete') fail(data.status)
      else if (received !== endIndex) fail('incomplete')
      else stop()
      return
    }
    if (data.type !== 'progress') return
    const { startIndex, frames } = data.range
    if (
      data.totalFrames !== request.eventTimes.length - 1 ||
      startIndex !== received ||
      received + frames.length > endIndex ||
      frames.some(
        (frame, i) =>
          frame.status !== 'compared' ||
          frame.startTime !== request.eventTimes[received + i] ||
          frame.endTime !== request.eventTimes[received + i + 1],
      )
    ) {
      fail('invalid-progress')
      return
    }
    onFrames(data.range)
    received += frames.length
    if (frames.length) resetTimeout()
    wake?.()
  }
  worker.onerror = (event) => {
    event.preventDefault()
    fail('worker-error')
  }
  worker.onmessageerror = () => fail('message-error')
  signal.addEventListener('abort', cancel)
  try {
    worker.postMessage(request)
  } catch {
    fail('startup')
  }

  return {
    stop,
    get completed() {
      return closed && !failure && received === endIndex
    },
    notifyPriority() {
      wake?.()
    },
    previewActivity(playing: boolean, seeking = false) {
      if (closed || signal.aborted) return
      worker.postMessage({ type: 'previewActivity', jobId: request.jobId, playing, seeking })
      // シーク中は両形式とも待機する。再生中も復号が進む ProRes では応答期限を保つ。
      const avc = request.input.previewPriority === 'avc'
      if (avc && playing) resetTimeout()
      else if (waitingSince !== undefined) {
        const now = performance.now()
        if (!previewPaused) timeoutMs -= Math.max(0, now - waitingSince)
        waitingSince = playing || seeking ? now : now + TIMELINE_DIFF_PREVIEW_GRACE_MS
      }
      previewPaused = avc && (playing || seeking)
      wake?.()
    },
    async wait(shouldWait = () => true) {
      while (!closed && shouldWait()) {
        const now = performance.now()
        const remaining = previewPaused ? Infinity : (waitingSince ??= now) + timeoutMs - now
        if (remaining <= 0) {
          fail('timeout')
          break
        }
        await new Promise<void>((resolve) => {
          const timer = Number.isFinite(remaining)
            ? setTimeout(() => fail('timeout'), remaining)
            : undefined
          wake = () => {
            clearTimeout(timer)
            wake = undefined
            resolve()
          }
        })
      }
      return closed
    },
    get received() {
      return received
    },
    get profile() {
      return profile
    },
    get failure() {
      return failure
    },
  }
}
