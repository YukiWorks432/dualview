import { useEffect } from 'react'

import {
  TIMELINE_DIFF_PREVIEW_GRACE_MS,
  type TimelineDiffPriority,
  type TimelineDiffRequest,
  type TimelineDiffSource,
  type TimelineDiffWorkerResponse,
} from '../lib/media/timelineDiffParallel'
import type {
  TimelineDiffThumbnailRequest,
  TimelineDiffThumbnailResponse,
} from '../lib/media/timelineDiffThumbnails'
import type { ReviewSource } from '../lib/media/timelineReview'
import { useMediaStore } from '../stores/mediaStore'
import { usePersistenceStore } from '../stores/persistenceStore'
import { usePlaybackStore } from '../stores/playbackStore'
import { useTimelineDiffStore, type TimelineDiffResolution } from '../stores/timelineDiffStore'
import { useTimelineStore } from '../stores/timelineStore'
import type { TimelineClip } from '../types'

interface TimelineDiffSnapshot {
  input: TimelineDiffRequest
  fingerprint: string
  reviewSource: ReviewSource | null
}

interface ActiveJob {
  worker: Worker
  jobId: string
  previewPriority: TimelineDiffRequest['previewPriority']
}

const PREVIEW_VIDEO = 'video[data-frame-source-media-id]'
// シークは解析の開始・再開をまたぐ。期限切れ後も video.seeking が残る場合がある。
let previewSeek: 'idle' | 'expired' | number = 'idle'

function isPreviewSeeking() {
  return Array.from(document.querySelectorAll<HTMLVideoElement>(PREVIEW_VIDEO)).some(
    (video) => video.seeking,
  )
}

function setPreviewSeek(state: 'seeking' | 'idle' | 'expired') {
  if (typeof previewSeek === 'number') clearTimeout(previewSeek)
  // 表示の切り替えで seeked が届かなくても復号を再開する。
  previewSeek =
    state === 'seeking' ? window.setTimeout(() => setPreviewSeek('expired'), 3600) : state
  if (activeJob?.previewPriority === 'avc') {
    notifyPreviewActivity(usePlaybackStore.getState().isPlaying)
  }
}

function notifyPreviewActivity(playing: boolean) {
  if (!activeJob?.previewPriority) return
  // 再指定は動画側で保留されることがある。実際のシークの終了と区別する。
  const seeking = !playing && activeJob.previewPriority === 'avc' && typeof previewSeek === 'number'
  if (useTimelineDiffStore.getState().jobId === activeJob.jobId) {
    useTimelineDiffStore.setState({
      pausedForPlayback: playing && activeJob.previewPriority === 'avc',
      previewPriorityUntil:
        playing || seeking ? Infinity : performance.now() + TIMELINE_DIFF_PREVIEW_GRACE_MS,
    })
  }
  activeJob.worker.postMessage({
    type: 'previewActivity',
    jobId: activeJob.jobId,
    playing,
    seeking,
  })
}

let activeJob: ActiveJob | null = null
let analysisSettledListener: (() => void) | null = null
let nextJobNumber = 1
const fileIdentity = new WeakMap<File, number>()
let nextFileIdentity = 1

function getAnalysisPriority(): TimelineDiffPriority {
  const { loopRegion, duration } = useTimelineStore.getState()
  if (loopRegion) {
    const time = Math.max(0, Math.min(loopRegion.inPoint, duration))
    const endTime = Math.max(0, Math.min(loopRegion.outPoint, duration))
    if (time < endTime) return { time, endTime }
  }
  return { time: usePlaybackStore.getState().currentTime }
}

function notifyAnalysisPriority(priority: TimelineDiffPriority): void {
  if (!activeJob) return
  activeJob.worker.postMessage({ type: 'priority', jobId: activeJob.jobId, priority })
}

function getFileIdentity(file: File): number {
  const existing = fileIdentity.get(file)
  if (existing !== undefined) return existing
  const identity = nextFileIdentity++
  fileIdentity.set(file, identity)
  return identity
}

function copyClip(clip: TimelineClip): TimelineClip {
  return { ...clip }
}

function buildSnapshot(
  resolution = useTimelineDiffStore.getState().resolution,
): TimelineDiffSnapshot {
  const timeline = useTimelineStore.getState()
  const mediaFiles = useMediaStore.getState().files
  const projectId = usePersistenceStore.getState().currentProjectId
  const clipsA = timeline.tracks.find((track) => track.type === 'a')?.clips.map(copyClip) ?? []
  const clipsB = timeline.tracks.find((track) => track.type === 'b')?.clips.map(copyClip) ?? []
  const usedMediaIds = new Set([...clipsA, ...clipsB].map((clip) => clip.mediaId))
  const mediaById = new Map(mediaFiles.map((media) => [media.id, media]))
  const sources: TimelineDiffSource[] = []

  for (const mediaId of usedMediaIds) {
    const media = mediaById.get(mediaId)
    if (!media) continue
    sources.push({
      id: media.id,
      type: media.type,
      file: media.file,
      hasAlpha: media.hasAlpha ?? false,
    })
  }

  // 埋め込み素材は開くたびに File が再生成される。確認記録には永続化される識別情報を使う。
  const signature = JSON.stringify({
    duration: timeline.duration,
    clipsA,
    clipsB,
    sources: sources.map(({ id, type, file, hasAlpha }) => [
      id,
      type,
      file.name,
      file.size,
      mediaById.get(id)?.reference?.lastModified,
      hasAlpha,
    ]),
    resolution,
  })
  const fingerprint = JSON.stringify({
    projectId,
    signature,
    files: sources.map(({ file }) => [getFileIdentity(file), file.lastModified]),
  })

  const hasProRes = sources.some(({ id }) => mediaById.get(id)?.playbackBackend === 'mediabunny')
  const largeAvc =
    resolution === 'standard' &&
    timeline.duration >= 60 &&
    clipsA.length === 1 &&
    clipsB.length === 1 &&
    sources.length > 0 &&
    sources.every(({ id }) => {
      const media = mediaById.get(id)
      return (
        media?.videoCodec === 'avc' &&
        media.height === 2160 &&
        (media.width === 3840 || media.width === 4096)
      )
    })
  return {
    fingerprint,
    reviewSource: projectId ? { projectId, signature } : null,
    input: {
      previewPriority: hasProRes ? 'prores' : largeAvc ? 'avc' : undefined,
      parallel: import.meta.env.VITE_PARALLEL_TIMELINE_DIFF !== '0',
      balanceResume: import.meta.env.VITE_TIMELINE_DIFF_BALANCED_RESUME === '1',
      separateScale: true,
      duration: timeline.duration,
      clipsA,
      clipsB,
      sources,
      colorThreshold: useTimelineDiffStore.getState().colorThreshold,
      thumbnailAreaThreshold: useTimelineDiffStore.getState().areaThreshold,
      resolution,
    },
  }
}

function cancelActiveJob(): void {
  if (!activeJob) return
  activeJob.worker.postMessage({ type: 'cancel', jobId: activeJob.jobId })
}

export function cancelTimelineDiffAnalysis(): void {
  if (!activeJob) return
  useTimelineDiffStore.getState().requestCancellation(activeJob.jobId)
  cancelActiveJob()
}

type AutoAnalysisReadiness = 'empty' | 'blocked' | 'ready'

function getAutoAnalysisReadiness(): AutoAnalysisReadiness {
  const tracks = useTimelineStore.getState().tracks
  const trackA = tracks.find((track) => track.type === 'a')
  const trackB = tracks.find((track) => track.type === 'b')

  if (!trackA?.clips.length || !trackB?.clips.length) return 'empty'

  const mediaFiles = useMediaStore.getState().files
  if (mediaFiles.some((media) => media.status === 'pending' || media.status === 'processing')) {
    return 'blocked'
  }

  const mediaById = new Map(mediaFiles.map((media) => [media.id, media]))
  const comparisonClips = [...trackA.clips, ...trackB.clips]
  const canAnalyze = comparisonClips.every((clip) => {
    const media = mediaById.get(clip.mediaId)
    return media?.type === 'video' && media.status === 'ready'
  })

  return canAnalyze ? 'ready' : 'blocked'
}

function notifyAnalysisSettled(): void {
  analysisSettledListener?.()
}

function startTimelineDiffAnalysisJob(continuePartial = false): void {
  const snapshot = buildSnapshot()
  const jobId = `timeline-diff-${nextJobNumber++}`
  const store = useTimelineDiffStore.getState()
  if (continuePartial && !store.canResume) return
  if (continuePartial && store.sourceFingerprint !== snapshot.fingerprint) {
    store.invalidate()
    return
  }

  const resume = continuePartial
    ? {
        totalFrames: store.totalFrames,
        ranges: store.comparedRanges.map(({ startIndex, endIndex }) => ({
          startIndex,
          intervals: store.frameTable
            .slice(startIndex, endIndex)
            .map(({ startTime, endTime }) => ({ startTime, endTime })),
        })),
      }
    : undefined
  cancelActiveJob()
  if (resume) store.resumeAnalysis(jobId)
  else store.beginAnalysis(jobId, snapshot.fingerprint, snapshot.reviewSource)

  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') {
    useTimelineDiffStore
      .getState()
      .finishAnalysis(
        jobId,
        'unsupported',
        'This browser does not support the worker and OffscreenCanvas features required for analysis.',
      )
    return
  }

  let worker: Worker
  try {
    worker = new Worker(new URL('../lib/media/timelineDiff.worker.ts', import.meta.url), {
      type: 'module',
    })
  } catch (error) {
    useTimelineDiffStore
      .getState()
      .finishAnalysis(
        jobId,
        'unsupported',
        error instanceof Error ? error.message : 'The analysis worker could not be started.',
      )
    return
  }

  activeJob = { worker, jobId, previewPriority: snapshot.input.previewPriority }
  worker.addEventListener('message', (event: MessageEvent<TimelineDiffWorkerResponse>) => {
    if (activeJob?.worker !== worker || event.data.jobId !== jobId) return

    if (event.data.type === 'overview') {
      const { index, frame, thumbnails } = event.data
      useTimelineDiffStore.getState().receiveOverview(jobId, index, frame, thumbnails)
      return
    }
    if (event.data.type === 'progress') {
      useTimelineDiffStore
        .getState()
        .receiveFrames(jobId, event.data.range, event.data.totalFrames, event.data.worker)
      return
    }

    const current = useTimelineDiffStore.getState()
    if (event.data.status === 'stale') {
      if (current.jobId === jobId) current.invalidate(event.data.message)
    } else {
      current.finishAnalysis(jobId, event.data.status, event.data.message, event.data.resumable)
    }
    worker.terminate()
    activeJob = null
    notifyAnalysisSettled()
  })

  worker.addEventListener('error', (event) => {
    if (activeJob?.worker !== worker) return
    useTimelineDiffStore
      .getState()
      .finishAnalysis(jobId, 'error', event.message || 'The analysis worker failed.')
    worker.terminate()
    activeJob = null
    notifyAnalysisSettled()
  })

  try {
    worker.postMessage({
      type: 'analyze',
      jobId,
      input: { ...snapshot.input, priority: getAnalysisPriority() },
      resume,
    })
    const playing = usePlaybackStore.getState().isPlaying
    const avc = activeJob.previewPriority === 'avc'
    if (avc && previewSeek === 'idle' && isPreviewSeeking()) {
      setPreviewSeek('seeking')
    } else if (playing || (avc && typeof previewSeek === 'number')) {
      notifyPreviewActivity(playing)
    }
  } catch (error) {
    useTimelineDiffStore
      .getState()
      .finishAnalysis(
        jobId,
        'error',
        error instanceof Error ? error.message : 'The video files could not be sent to the worker.',
      )
    worker.terminate()
    activeJob = null
    notifyAnalysisSettled()
  }
}

export function startTimelineDiffAnalysis(): void {
  startTimelineDiffAnalysisJob()
}

export function resumeTimelineDiffAnalysis(): void {
  startTimelineDiffAnalysisJob(true)
}

export function canRestoreTimelineDiffSettings(resolution: TimelineDiffResolution): boolean {
  const { fingerprint } = buildSnapshot(resolution)
  return useTimelineDiffStore.getState().hasResult(fingerprint)
}

export function requestTimelineDiffThumbnails(
  fingerprint: string,
  sampleTimes: number[],
  onUnavailable: (sampleTime: number) => void,
): () => void {
  const { input, fingerprint: current } = buildSnapshot()
  if (fingerprint !== current) return () => {}
  const remaining = new Set(sampleTimes)
  const { colorThreshold } = input
  const fail = () => {
    for (const time of remaining) onUnavailable(time)
    remaining.clear()
  }
  let worker: Worker
  try {
    worker = new Worker(new URL('../lib/media/timelineDiff.worker.ts', import.meta.url), {
      type: 'module',
    })
  } catch {
    fail()
    return () => {}
  }
  worker.onmessage = ({ data }: MessageEvent<TimelineDiffThumbnailResponse>) => {
    if (!remaining.delete(data.sampleTime)) return
    if (data.thumbnail) {
      useTimelineDiffStore.getState().receiveThumbnail(fingerprint, colorThreshold, data.thumbnail)
    } else {
      onUnavailable(data.sampleTime)
    }
    if (!remaining.size) worker.terminate()
  }
  worker.onerror = () => {
    worker.terminate()
    fail()
  }
  try {
    worker.postMessage({
      type: 'thumbnails',
      input,
      sampleTimes,
    } satisfies TimelineDiffThumbnailRequest)
  } catch {
    worker.terminate()
    fail()
  }
  return () => worker.terminate()
}

export function useTimelineDiffLifecycle(): void {
  useEffect(() => {
    let lastFingerprint = buildSnapshot().fingerprint
    let autoAnalysisArmed = true
    let autoAnalysisTimer: ReturnType<typeof setTimeout> | null = null
    let lifecycleActive = true

    const scheduleAutoAnalysis = () => {
      if (!lifecycleActive) return
      if (autoAnalysisTimer !== null) clearTimeout(autoAnalysisTimer)
      autoAnalysisTimer = setTimeout(() => {
        autoAnalysisTimer = null

        const readiness = getAutoAnalysisReadiness()
        if (readiness === 'empty') {
          autoAnalysisArmed = true
          return
        }
        if (!autoAnalysisArmed || readiness !== 'ready') return

        const status = useTimelineDiffStore.getState().status
        if (status === 'analyzing' || status === 'cancelling') {
          autoAnalysisArmed = false
          return
        }
        if (activeJob) return

        autoAnalysisArmed = false
        startTimelineDiffAnalysisJob()
      }, 0)
    }

    const refreshFingerprint = () => {
      const { fingerprint: nextFingerprint, reviewSource } = buildSnapshot()
      if (nextFingerprint !== lastFingerprint) {
        lastFingerprint = nextFingerprint
        cancelActiveJob()
        const store = useTimelineDiffStore.getState()
        store.invalidate(
          'Timeline, project, media, or analysis settings changed. Run the comparison again.',
        )
        if (store.restoreResult(nextFingerprint, reviewSource)) {
          autoAnalysisArmed = false
          if (autoAnalysisTimer !== null) clearTimeout(autoAnalysisTimer)
          autoAnalysisTimer = null
          return
        }
      }

      scheduleAutoAnalysis()
    }

    const onSeek = (event: Event) => {
      if (!(event.target instanceof HTMLVideoElement) || !event.target.matches(PREVIEW_VIDEO))
        return
      if (event.type === 'seeked' && isPreviewSeeking()) return
      setPreviewSeek(event.type === 'seeking' ? 'seeking' : 'idle')
    }
    document.addEventListener('seeking', onSeek, true)
    document.addEventListener('seeked', onSeek, true)
    const unsubscribePlayback = usePlaybackStore.subscribe((state, previous) => {
      if (state.isPlaying !== previous.isPlaying || state.seekRevision !== previous.seekRevision) {
        notifyPreviewActivity(state.isPlaying)
      }
      if (state.seekRevision !== previous.seekRevision) {
        notifyAnalysisPriority({ time: state.currentTime })
      }
    })
    const unsubscribeTimeline = useTimelineStore.subscribe((state, previous) => {
      if (state.tracks !== previous.tracks || state.duration !== previous.duration) {
        refreshFingerprint()
      }
      if (state.loopRegion !== previous.loopRegion) notifyAnalysisPriority(getAnalysisPriority())
    })
    const unsubscribeMedia = useMediaStore.subscribe((state, previous) => {
      if (state.files !== previous.files) refreshFingerprint()
    })
    const unsubscribeProject = usePersistenceStore.subscribe((state, previous) => {
      if (state.currentProjectId !== previous.currentProjectId) refreshFingerprint()
    })
    const unsubscribeSettings = useTimelineDiffStore.subscribe((state, previous) => {
      if (state.resolution !== previous.resolution) {
        refreshFingerprint()
        return
      }

      if (state.status !== previous.status) {
        if (state.status === 'analyzing') autoAnalysisArmed = false
        scheduleAutoAnalysis()
      }
    })

    analysisSettledListener = scheduleAutoAnalysis
    scheduleAutoAnalysis()

    return () => {
      lifecycleActive = false
      if (analysisSettledListener === scheduleAutoAnalysis) analysisSettledListener = null
      unsubscribeTimeline()
      unsubscribePlayback()
      if (typeof previewSeek === 'number') clearTimeout(previewSeek)
      previewSeek = 'idle'
      document.removeEventListener('seeking', onSeek, true)
      document.removeEventListener('seeked', onSeek, true)
      unsubscribeMedia()
      unsubscribeProject()
      unsubscribeSettings()
      if (autoAnalysisTimer !== null) clearTimeout(autoAnalysisTimer)
      cancelActiveJob()
    }
  }, [])
}
