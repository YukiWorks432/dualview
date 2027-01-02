import { create } from 'zustand'

import {
  appendTimelineDiffSegments,
  buildTimelineDiffSegments,
  findTimelineDiffSegmentAtTime,
  timelineDiffScoreAtThreshold,
  type TimelineDiffFrameScore,
  type TimelineDiffSegment,
} from '../lib/media/timelineDiff'
import type { IndexRange, TimelineDiffRange } from '../lib/media/timelineDiffParallel'
import { timelineDiffProgressPercent } from '../lib/media/timelineDiffProgress'
import {
  retainTimelineDiffThumbnails,
  type TimelineDiffThumbnail,
} from '../lib/media/timelineDiffThumbnails'
import {
  loadReview,
  recordReview,
  reviewMarksFor,
  type ReviewBook,
  type ReviewSource,
  type ReviewMark,
} from '../lib/media/timelineReview'

export type { ReviewMark }
export type TimelineDiffResolution = 'standard' | 'detailed'
export type TimelineDiffAnalysisStatus =
  | 'idle'
  | 'analyzing'
  | 'cancelling'
  | 'complete'
  | 'partial'
  | 'stale'
  | 'unsupported'
  | 'error'

interface TimelineDiffStore {
  reviewBook: ReviewBook
  reviewMarks: ReadonlyMap<number, ReviewMark>
  markInterval: (interval: TimelineDiffSegment, mark: ReviewMark | null, comment?: string) => void
  canResume: boolean
  colorThreshold: number
  areaThreshold: number
  resolution: TimelineDiffResolution
  status: TimelineDiffAnalysisStatus
  message: string | null
  progress: number
  completedFrames: number
  totalFrames: number
  startedAt: number
  elapsedSeconds: number | null
  previewPriorityUntil: number
  pausedForPlayback: boolean
  previewSeek: { revision: number; thumbnail: TimelineDiffThumbnail } | null
  workerTimes: Record<number, number>
  jobId: string | null
  sourceFingerprint: string | null
  frameTable: TimelineDiffFrameScore[]
  overview: Record<number, TimelineDiffFrameScore>
  comparedRanges: IndexRange[]
  frames: TimelineDiffFrameScore[]
  segments: TimelineDiffSegment[]
  thumbnails: ReadonlyMap<number, TimelineDiffThumbnail>
  displayedThumbnailTimes: ReadonlySet<number>
  setDisplayedThumbnailTimes: (times: readonly number[]) => void
  receiveThumbnail: (
    fingerprint: string,
    colorThreshold: number,
    thumbnail: TimelineDiffThumbnail,
  ) => void

  setColorThreshold: (threshold: number) => void
  setResolution: (resolution: TimelineDiffResolution) => void
  setAreaThreshold: (threshold: number) => void
  beginAnalysis: (jobId: string, sourceFingerprint: string, source?: ReviewSource | null) => void
  resumeAnalysis: (jobId: string) => void
  receiveOverview: (
    jobId: string,
    index: number,
    frame: TimelineDiffFrameScore,
    thumbnails?: TimelineDiffRange['thumbnails'],
  ) => void
  receiveFrames: (
    jobId: string,
    range: TimelineDiffRange,
    totalFrames: number,
    worker?: number,
  ) => void
  requestCancellation: (jobId: string) => void
  finishAnalysis: (
    jobId: string,
    status: 'complete' | 'partial' | 'unsupported' | 'error',
    message?: string,
    resumable?: boolean,
  ) => void
  invalidate: (message?: string) => void
  hasResult: (fingerprint: string) => boolean
  restoreResult: (fingerprint: string, source?: ReviewSource | null) => boolean
}

type SavedResult = Pick<
  TimelineDiffStore,
  | 'frameTable'
  | 'comparedRanges'
  | 'status'
  | 'message'
  | 'progress'
  | 'completedFrames'
  | 'totalFrames'
  | 'elapsedSeconds'
  | 'canResume'
>

const savedResults = new Map<string, SavedResult>()
const maxResults = 5

function trimSavedResults(limit: number) {
  while (savedResults.size > limit) {
    const oldest = savedResults.keys().next()
    if (!oldest.done) savedResults.delete(oldest.value)
  }
}

function saveResult(state: TimelineDiffStore) {
  const {
    sourceFingerprint,
    frameTable,
    comparedRanges,
    status,
    message,
    progress,
    completedFrames,
    totalFrames,
    elapsedSeconds,
    canResume,
  } = state
  if (!sourceFingerprint || (status !== 'complete' && !canResume)) return
  savedResults.delete(sourceFingerprint)
  savedResults.set(sourceFingerprint, {
    frameTable,
    comparedRanges,
    status,
    message,
    progress,
    completedFrames,
    totalFrames,
    elapsedSeconds,
    canResume,
  })
  trimSavedResults(maxResults)
}

function mergeRange(ranges: IndexRange[], startIndex: number, endIndex: number): IndexRange[] {
  const start = ranges.findIndex((range) => range.endIndex >= startIndex)
  if (start === -1) return [...ranges, { startIndex, endIndex }]

  let end = start
  while (end < ranges.length && ranges[end].startIndex <= endIndex) {
    startIndex = Math.min(startIndex, ranges[end].startIndex)
    endIndex = Math.max(endIndex, ranges[end].endIndex)
    end++
  }
  return [...ranges.slice(0, start), { startIndex, endIndex }, ...ranges.slice(end)]
}

function buildSegments(
  frameTable: TimelineDiffFrameScore[],
  ranges: IndexRange[],
  threshold: number,
) {
  return ranges.flatMap(({ startIndex, endIndex }) =>
    buildTimelineDiffSegments(frameTable.slice(startIndex, endIndex), threshold),
  )
}

function clampThreshold(value: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0))
}

function updateThumbnails(
  state: TimelineDiffStore,
  incoming: readonly TimelineDiffThumbnail[] = [],
) {
  if (!state.thumbnails.size && !incoming.length) return state.thumbnails
  // 未確定の候補も一覧と同じ上限に含め、確定後は区間の最大値だけを残す。
  const times = new Set(state.segments.map((segment) => segment.maxDifferenceTime))
  for (const [index, frame] of Object.entries(state.overview)) {
    if (!state.frameTable[Number(index)]) times.add(frame.sampleTime)
  }
  return retainTimelineDiffThumbnails(
    state.thumbnails,
    incoming,
    times,
    state.displayedThumbnailTimes,
  )
}

function openReview(
  state: TimelineDiffStore,
  source: ReviewSource | null,
  segments: TimelineDiffSegment[] = [],
  color = state.colorThreshold,
  area = state.areaThreshold,
) {
  const reviewBook = loadReview(source, color, area)
  return { reviewBook, reviewMarks: reviewMarksFor(reviewBook, segments) }
}

const emptyReview = {
  reviewBook: loadReview(null, 0, 0),
  reviewMarks: new Map<number, ReviewMark>(),
}

const emptyThumbnails: ReadonlyMap<number, TimelineDiffThumbnail> = new Map()

function markSettingsStale(state: TimelineDiffStore, resolution: TimelineDiffResolution) {
  const hasAnalysis = state.status !== 'idle' || state.frames.length > 0
  saveResult(state)
  return {
    resolution,
    ...(hasAnalysis
      ? {
          status: 'stale' as const,
          canResume: false,
          message: 'Analysis settings changed. Run the comparison again.',
          progress: 0,
          completedFrames: 0,
          totalFrames: 0,
          jobId: null,
          sourceFingerprint: null,
          frameTable: [],
          overview: {},
          comparedRanges: [],
          frames: [],
          segments: [],
          ...emptyReview,
          previewSeek: null,
          thumbnails: emptyThumbnails,
          workerTimes: {},
        }
      : {}),
  }
}

export const useTimelineDiffStore = create<TimelineDiffStore>((set, get) => ({
  canResume: false,
  colorThreshold: 0.1,
  areaThreshold: 0.02,
  resolution: 'standard',
  status: 'idle',
  message: null,
  progress: 0,
  completedFrames: 0,
  totalFrames: 0,
  startedAt: 0,
  elapsedSeconds: null,
  previewPriorityUntil: 0,
  pausedForPlayback: false,
  jobId: null,
  sourceFingerprint: null,
  frameTable: [],
  overview: {},
  comparedRanges: [],
  frames: [],
  segments: [],
  thumbnails: emptyThumbnails,
  workerTimes: {},

  ...emptyReview,
  previewSeek: null,
  markInterval: (interval, mark, comment) =>
    set((state) => {
      const current = findTimelineDiffSegmentAtTime(state.segments, interval.startTime)
      if (current?.startTime !== interval.startTime || current.endTime !== interval.endTime)
        return state
      const previous = state.reviewMarks.get(interval.startTime)
      const note =
        previous === 'held' && mark === 'held'
          ? (comment ?? state.reviewBook.entries.get(interval.startTime)!.comment)
          : ''
      const reviewBook = recordReview(
        state.reviewBook,
        state.colorThreshold,
        state.areaThreshold,
        current,
        mark,
        note,
      )
      return previous === mark
        ? { reviewBook }
        : { reviewBook, reviewMarks: reviewMarksFor(reviewBook, state.segments) }
    }),

  displayedThumbnailTimes: new Set(),
  setDisplayedThumbnailTimes: (times) => set({ displayedThumbnailTimes: new Set(times) }),
  receiveThumbnail: (fingerprint, colorThreshold, thumbnail) =>
    set((state) => {
      if (state.sourceFingerprint !== fingerprint || state.colorThreshold !== colorThreshold) {
        return state
      }
      if (state.thumbnails.has(thumbnail.sampleTime)) return state
      return { thumbnails: updateThumbnails(state, [thumbnail]) }
    }),

  setResolution: (resolution) =>
    set((state) =>
      state.resolution === resolution ? state : markSettingsStale(state, resolution),
    ),

  setColorThreshold: (threshold) =>
    set((state) => {
      const colorThreshold = Math.round(clampThreshold(threshold) * 100) / 100
      if (colorThreshold === state.colorThreshold) return state
      const frameTable = state.frameTable.map((frame) =>
        timelineDiffScoreAtThreshold(frame, colorThreshold),
      )
      const segments = buildSegments(frameTable, state.comparedRanges, state.areaThreshold)
      return {
        colorThreshold,
        ...openReview(state, state.reviewBook.source, segments, colorThreshold),
        previewSeek: null,
        thumbnails: emptyThumbnails,
        frameTable,
        overview: Object.fromEntries(
          Object.entries(state.overview).map(([index, frame]) => [
            index,
            timelineDiffScoreAtThreshold(frame, colorThreshold),
          ]),
        ),
        frames: frameTable.flat(),
        segments,
      }
    }),

  setAreaThreshold: (threshold) =>
    set((state) => {
      const areaThreshold = clampThreshold(threshold)
      if (areaThreshold === state.areaThreshold) return state
      const segments = buildSegments(state.frameTable, state.comparedRanges, areaThreshold)
      return {
        areaThreshold,
        segments,
        ...openReview(
          state,
          state.reviewBook.source,
          segments,
          state.colorThreshold,
          areaThreshold,
        ),
        previewSeek: null,
        thumbnails: updateThumbnails({ ...state, segments }),
      }
    }),

  beginAnalysis: (jobId, sourceFingerprint, source = null) => {
    savedResults.delete(sourceFingerprint)
    set({
      status: 'analyzing',
      canResume: false,
      message: null,
      progress: 0,
      completedFrames: 0,
      totalFrames: 0,
      startedAt: performance.now(),
      elapsedSeconds: null,
      previewPriorityUntil: 0,
      jobId,
      ...openReview(get(), source),
      previewSeek: null,
      sourceFingerprint,
      frameTable: [],
      overview: {},
      comparedRanges: [],
      frames: [],
      segments: [],
      thumbnails: emptyThumbnails,
      workerTimes: {},
    })
  },

  resumeAnalysis: (jobId) =>
    set({
      status: 'analyzing',
      jobId,
      canResume: false,
      message: null,
      startedAt: performance.now(),
      elapsedSeconds: null,
      previewPriorityUntil: 0,
      workerTimes: {},
    }),

  receiveOverview: (jobId, index, frame, thumbnails) =>
    set((state) => {
      if (state.jobId !== jobId || state.status !== 'analyzing') return state
      const overview = {
        ...state.overview,
        [index]: timelineDiffScoreAtThreshold(frame, state.colorThreshold),
      }
      if (thumbnails?.colorThreshold !== state.colorThreshold) return { overview }
      return { overview, thumbnails: updateThumbnails({ ...state, overview }, thumbnails.entries) }
    }),

  receiveFrames: (jobId, { startIndex, frames: batch, thumbnails }, totalFrames, worker = 0) =>
    set((state) => {
      if (state.jobId !== jobId) return state
      const frameTable = state.frameTable.slice()
      let completedFrames = state.completedFrames
      for (const [offset, frame] of batch.entries()) {
        const index = startIndex + offset
        if (frameTable[index]) continue
        frameTable[index] = timelineDiffScoreAtThreshold(frame, state.colorThreshold)
        completedFrames++
      }
      if (completedFrames === state.completedFrames) return state
      const comparedRanges = mergeRange(state.comparedRanges, startIndex, startIndex + batch.length)
      const segments =
        startIndex === state.frameTable.length
          ? appendTimelineDiffSegments(
              state.segments,
              state.frames,
              frameTable.slice(startIndex),
              state.areaThreshold,
            )
          : buildSegments(frameTable, comparedRanges, state.areaThreshold)
      return {
        reviewMarks: state.reviewBook.entries.size
          ? reviewMarksFor(state.reviewBook, segments)
          : state.reviewMarks,
        frameTable,
        comparedRanges,
        frames: frameTable.flat(),
        segments,
        thumbnails: updateThumbnails(
          { ...state, frameTable, segments },
          thumbnails?.colorThreshold === state.colorThreshold ? thumbnails.entries : [],
        ),
        completedFrames,
        totalFrames,
        workerTimes: { ...state.workerTimes, [worker]: batch[batch.length - 1].endTime },
        progress: timelineDiffProgressPercent(completedFrames, totalFrames),
      }
    }),

  requestCancellation: (jobId) =>
    set((state) =>
      state.jobId === jobId && state.status === 'analyzing'
        ? {
            status: 'cancelling',
            message: 'Stopping analysis…',
            overview: {},
            thumbnails: updateThumbnails({ ...state, overview: {} }),
          }
        : state,
    ),

  finishAnalysis: (jobId, status, message, resumable = false) =>
    set((state) => {
      if (state.jobId !== jobId) return state
      const canResume =
        status === 'partial' &&
        resumable &&
        state.completedFrames > 0 &&
        state.completedFrames < state.totalFrames &&
        state.frames.every((frame) => frame.status === 'compared')

      if (status === 'complete' || canResume) trimSavedResults(maxResults - 1)
      return {
        status,
        canResume,
        message: message ?? null,
        jobId: null,
        overview: {},
        thumbnails: updateThumbnails({ ...state, overview: {} }),
        workerTimes: {},
        progress: status === 'complete' ? 100 : state.progress,
        elapsedSeconds: status === 'complete' ? (performance.now() - state.startedAt) / 1000 : null,
      }
    }),

  invalidate: (message = 'Timeline or media changed. Run the comparison again.') =>
    set((state) => {
      const hasAnalysis = state.status !== 'idle' || state.frames.length > 0
      if (!hasAnalysis) return state
      saveResult(state)
      return {
        status: 'stale',
        canResume: false,
        message,
        progress: 0,
        completedFrames: 0,
        totalFrames: 0,
        jobId: null,
        sourceFingerprint: null,
        ...emptyReview,
        previewSeek: null,
        frameTable: [],
        overview: {},
        comparedRanges: [],
        frames: [],
        segments: [],
        thumbnails: emptyThumbnails,
        workerTimes: {},
      }
    }),

  hasResult: (fingerprint) => savedResults.has(fingerprint),

  restoreResult: (fingerprint, source = null) => {
    const result = savedResults.get(fingerprint)
    if (!result) return false
    savedResults.delete(fingerprint)
    if (get().sourceFingerprint !== fingerprint) saveResult(get())
    set((state) => {
      const frameTable = result.frameTable.map((frame) =>
        timelineDiffScoreAtThreshold(frame, state.colorThreshold),
      )
      const segments = buildSegments(frameTable, result.comparedRanges, state.areaThreshold)
      return {
        ...result,
        ...openReview(state, source, segments),
        previewSeek: null,
        overview: {},
        thumbnails: emptyThumbnails,
        frameTable,
        frames: frameTable.flat(),
        sourceFingerprint: fingerprint,
        segments,
        jobId: null,
        workerTimes: {},
      }
    })
    return true
  },
}))
