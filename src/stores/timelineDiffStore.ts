import { create } from 'zustand'

import {
  appendTimelineDiffSegments,
  buildTimelineDiffSegments,
  timelineDiffScoreAtThreshold,
  type TimelineDiffFrameScore,
  type TimelineDiffSegment,
} from '../lib/media/timelineDiff'
import type { TimelineDiffRange } from '../lib/media/timelineDiffParallel'
import { timelineDiffProgressPercent } from '../lib/media/timelineDiffProgress'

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
  workerTime: number | undefined
  jobId: string | null
  sourceFingerprint: string | null
  frames: TimelineDiffFrameScore[]
  segments: TimelineDiffSegment[]
  preview: Record<number, TimelineDiffRange>
  savedTail: TimelineDiffRange | undefined

  setColorThreshold: (threshold: number) => void
  setResolution: (resolution: TimelineDiffResolution) => void
  setAreaThreshold: (threshold: number) => void
  beginAnalysis: (jobId: string, sourceFingerprint: string) => void
  resumeAnalysis: (jobId: string) => void
  appendFrames: (
    jobId: string,
    frames: TimelineDiffFrameScore[],
    completedFrames: number,
    totalFrames: number,
    workerTime?: number,
  ) => void
  updatePreview: (jobId: string, partition: number, range: TimelineDiffRange | null) => void
  requestCancellation: (jobId: string) => void
  finishAnalysis: (
    jobId: string,
    status: 'complete' | 'partial' | 'unsupported' | 'error',
    message?: string,
    resumable?: boolean,
    savedTail?: TimelineDiffRange,
  ) => void
  invalidate: (message?: string) => void
  hasResult: (fingerprint: string) => boolean
  restoreResult: (fingerprint: string) => boolean
}

type SavedResult = Pick<
  TimelineDiffStore,
  | 'frames'
  | 'status'
  | 'message'
  | 'progress'
  | 'completedFrames'
  | 'totalFrames'
  | 'elapsedSeconds'
  | 'canResume'
  | 'savedTail'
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
    frames,
    status,
    message,
    progress,
    completedFrames,
    totalFrames,
    elapsedSeconds,
    canResume,
    savedTail,
  } = state
  if (!sourceFingerprint || (status !== 'complete' && !canResume)) return
  savedResults.delete(sourceFingerprint)
  savedResults.set(sourceFingerprint, {
    frames,
    status,
    message,
    progress,
    completedFrames,
    totalFrames,
    elapsedSeconds,
    canResume,
    savedTail,
  })
  trimSavedResults(maxResults)
}

function clampThreshold(value: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0))
}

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
          frames: [],
          segments: [],
          preview: {},
          savedTail: undefined,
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
  workerTime: undefined,
  jobId: null,
  sourceFingerprint: null,
  frames: [],
  segments: [],
  preview: {},
  savedTail: undefined,

  setResolution: (resolution) =>
    set((state) =>
      state.resolution === resolution ? state : markSettingsStale(state, resolution),
    ),

  setColorThreshold: (threshold) =>
    set((state) => {
      const colorThreshold = Math.round(clampThreshold(threshold) * 100) / 100
      if (colorThreshold === state.colorThreshold) return state
      const frames = state.frames.map((frame) =>
        timelineDiffScoreAtThreshold(frame, colorThreshold),
      )
      const preview = { ...state.preview }
      for (const partition of Object.keys(preview).map(Number)) {
        const range = preview[partition]
        preview[partition] = {
          ...range,
          frames: range.frames.map((frame) => timelineDiffScoreAtThreshold(frame, colorThreshold)),
        }
      }
      return {
        colorThreshold,
        frames,
        preview,
        segments: buildTimelineDiffSegments(frames, state.areaThreshold),
      }
    }),

  setAreaThreshold: (threshold) =>
    set((state) => {
      const areaThreshold = clampThreshold(threshold)
      if (areaThreshold === state.areaThreshold) return state
      return {
        areaThreshold,
        segments: buildTimelineDiffSegments(state.frames, areaThreshold),
      }
    }),

  beginAnalysis: (jobId, sourceFingerprint) => {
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
      workerTime: undefined,
      jobId,
      sourceFingerprint,
      frames: [],
      segments: [],
      preview: {},
      savedTail: undefined,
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
      workerTime: undefined,
    }),

  appendFrames: (jobId, batch, completedFrames, totalFrames, workerTime) =>
    set((state) => {
      if (state.jobId !== jobId) return state
      const scored = batch.map((frame) => timelineDiffScoreAtThreshold(frame, state.colorThreshold))
      const frames = state.frames.concat(scored)
      return {
        frames,
        segments: appendTimelineDiffSegments(
          state.segments,
          state.frames,
          scored,
          state.areaThreshold,
        ),
        completedFrames,
        totalFrames,
        workerTime,
        progress: timelineDiffProgressPercent(completedFrames, totalFrames),
      }
    }),

  updatePreview: (jobId, partition, range) =>
    set((state) => {
      if (state.jobId !== jobId || state.status !== 'analyzing') return state
      const current = state.preview[partition]
      if (!range && !current) return state
      const preview = { ...state.preview }
      if (range) {
        const frames = range.frames.map((frame) =>
          timelineDiffScoreAtThreshold(frame, state.colorThreshold),
        )
        preview[partition] = current
          ? { startIndex: current.startIndex, frames: current.frames.concat(frames) }
          : { ...range, frames }
      } else {
        delete preview[partition]
      }
      return { preview }
    }),

  requestCancellation: (jobId) =>
    set((state) =>
      state.jobId === jobId && state.status === 'analyzing'
        ? { status: 'cancelling', message: 'Stopping analysis…' }
        : state,
    ),

  finishAnalysis: (jobId, status, message, resumable = false, savedTail) =>
    set((state) => {
      if (state.jobId !== jobId) return state
      const canResume =
        status === 'partial' &&
        resumable &&
        state.frames.length > 0 &&
        state.frames.length === state.completedFrames &&
        state.completedFrames < state.totalFrames &&
        state.frames.every((frame) => frame.status === 'compared')

      if (status === 'complete' || canResume) trimSavedResults(maxResults - 1)
      return {
        status,
        canResume,
        message: message ?? null,
        jobId: null,
        preview: {},
        savedTail: status === 'partial' && resumable ? savedTail : undefined,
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
        frames: [],
        segments: [],
        preview: {},
        savedTail: undefined,
      }
    }),

  hasResult: (fingerprint) => savedResults.has(fingerprint),

  restoreResult: (fingerprint) => {
    const result = savedResults.get(fingerprint)
    if (!result) return false
    savedResults.delete(fingerprint)
    if (get().sourceFingerprint !== fingerprint) saveResult(get())
    set((state) => {
      const frames = result.frames.map((frame) =>
        timelineDiffScoreAtThreshold(frame, state.colorThreshold),
      )
      return {
        ...result,
        frames,
        sourceFingerprint: fingerprint,
        segments: buildTimelineDiffSegments(frames, state.areaThreshold),
        jobId: null,
        preview: {},
      }
    })
    return true
  },
}))
