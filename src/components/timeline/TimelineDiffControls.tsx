import { ArrowLeft, ArrowRight, ChevronDown, Loader2, Play, Square } from 'lucide-react'
import { useEffect, useState } from 'react'

import {
  cancelTimelineDiffAnalysis,
  canRestoreTimelineDiffSettings,
  resumeTimelineDiffAnalysis,
  startTimelineDiffAnalysis,
} from '../../hooks/useTimelineDiff'
import {
  inspectTimelineDiff,
  navigateTimelineDiffHighlight,
} from '../../lib/media/timelineDiffNavigation'
import {
  estimateTimelineDiffSeconds,
  formatTimelineDiffEstimate,
  timelineDiffProgressLabel,
} from '../../lib/media/timelineDiffProgress'
import type { TimelineDiffThumbnail } from '../../lib/media/timelineDiffThumbnails'
import { cn, formatTime } from '../../lib/utils'
import { useTimelineDiffStore, type TimelineDiffResolution } from '../../stores/timelineDiffStore'
import { useTimelineStore } from '../../stores/timelineStore'
import { Slider } from '../ui'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '../ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu'
import { Select } from '../ui/select'
import { formatDifferenceRate } from './formatDifferenceRate'
import { DifferenceThumbnails, TimelineDiffList } from './TimelineDiffList'

function statusLabel(status: string): string {
  switch (status) {
    case 'analyzing':
      return 'Analyzing'
    case 'cancelling':
      return 'Stopping'
    case 'complete':
      return 'Complete'
    case 'partial':
      return 'Partial results'
    case 'stale':
      return 'Outdated'
    case 'unsupported':
      return 'Unsupported'
    case 'error':
      return 'Failed'
    default:
      return 'Not analyzed'
  }
}

export function TimelineDiffControls({ onOpenReview }: { onOpenReview: () => void }) {
  const tracks = useTimelineStore((state) => state.tracks)
  const canResume = useTimelineDiffStore((state) => state.canResume)
  const colorThreshold = useTimelineDiffStore((state) => state.colorThreshold)
  const setColorThreshold = useTimelineDiffStore((state) => state.setColorThreshold)
  const activeResolution = useTimelineDiffStore((state) => state.resolution)
  const fingerprint = useTimelineDiffStore((state) => state.sourceFingerprint)
  const [draft, setDraft] = useState<{
    fingerprint: string
    resolution: TimelineDiffResolution
  } | null>(null)
  if (draft && draft.fingerprint !== fingerprint) setDraft(null)
  const resolution = draft?.fingerprint === fingerprint ? draft.resolution : activeResolution
  const changed = resolution !== activeResolution
  const willRestore = changed && canRestoreTimelineDiffSettings(resolution)
  const updateResolution = (resolution: TimelineDiffResolution) => {
    if (fingerprint) setDraft({ fingerprint, resolution })
    else useTimelineDiffStore.getState().setResolution(resolution)
  }
  const areaThreshold = useTimelineDiffStore((state) => state.areaThreshold)
  const setAreaThreshold = useTimelineDiffStore((state) => state.setAreaThreshold)
  const status = useTimelineDiffStore((state) => state.status)
  const paused = useTimelineDiffStore(
    (state) => state.pausedForPlayback && state.previewPriorityUntil === Infinity,
  )
  const reviewed = useTimelineDiffStore((state) => {
    let count = 0
    for (const mark of state.reviewMarks.values()) if (mark === 'reviewed') count++
    return count
  })
  const previewActive = useTimelineDiffStore((state) => state.previewPriorityUntil === Infinity)
  const message = useTimelineDiffStore((state) => state.message)
  const progress = useTimelineDiffStore(timelineDiffProgressLabel)
  const highlightCount = useTimelineDiffStore((state) => state.segments.length)
  const overview = useTimelineDiffStore((state) => state.overview)
  const frameTable = useTimelineDiffStore((state) => state.frameTable)
  const samples = Object.entries(overview)
  let likelyCount = 0
  let pendingSamples = 0
  const thumbnails = useTimelineDiffStore((state) => state.thumbnails)
  const pendingLikely: OverviewItem[] = []
  for (const [index, frame] of samples) {
    const rate = frame.differenceRate ?? 0
    const likely = rate > 0 && rate >= areaThreshold
    if (likely) likelyCount++
    if (frameTable[Number(index)]) continue
    pendingSamples++
    if (likely) {
      pendingLikely.push({
        time: frame.sampleTime,
        rate,
        thumbnail: thumbnails.get(frame.sampleTime),
      })
    }
  }
  const hasHighlights = highlightCount > 0
  const completed = useTimelineDiffStore((state) => state.completedFrames)
  const elapsedSeconds = useTimelineDiffStore((state) => state.elapsedSeconds)
  const secondsLeft = useScanEstimate(status === 'analyzing', completed)
  const canAnalyze =
    (tracks.find((track) => track.type === 'a')?.clips.length ?? 0) > 0 &&
    (tracks.find((track) => track.type === 'b')?.clips.length ?? 0) > 0
  const isRunning = status === 'analyzing' || status === 'cancelling'
  const showScanSummary = isRunning || status === 'complete' || status === 'partial'
  // 2本そろったら先読みの件数や残り時間のための行を確保し、時間軸の上下移動を防ぐ。
  const reserveSummary = canAnalyze || showScanSummary

  return (
    <div
      data-marquee-ignore
      role="group"
      aria-label="Timeline difference controls"
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border bg-surface px-2 py-1 text-[10px] whitespace-nowrap"
    >
      <div
        className={cn(
          'flex min-w-0 grow flex-wrap items-center gap-x-2 gap-y-1',
          reserveSummary && '@max-[1536px]/timeline:basis-full',
        )}
      >
        <div
          role="group"
          aria-label="Analysis actions"
          className="flex flex-wrap items-center gap-x-2 gap-y-1"
        >
          <span className="hidden font-medium text-text-secondary @min-[640px]/timeline:inline">
            A/B difference
          </span>
          <span className="text-text-muted" title={message ?? undefined}>
            {status === 'analyzing' && previewActive
              ? paused
                ? 'Preview priority · Scan resumes after playback'
                : 'Preview priority'
              : statusLabel(status)}
          </span>
          {showScanSummary && (
            <span className="text-text-muted">
              Scanned {progress}
              {secondsLeft !== null && ` · about ${formatTimelineDiffEstimate(secondsLeft)} left`}
              {status === 'complete' &&
                elapsedSeconds !== null &&
                ` · ${elapsedSeconds.toFixed(1)} s`}
            </span>
          )}
          {status === 'analyzing' && !paused && (
            <Loader2 className="h-3 w-3 animate-spin text-accent" />
          )}
          {canResume && (
            <button
              onClick={resumeTimelineDiffAnalysis}
              className="surface-control-elevation ui-radius-sm inline-flex h-6 items-center gap-1 border border-accent/50 px-2 text-text-primary hover:bg-surface-hover"
              title="Continue with the applied settings and reuse verified intervals"
            >
              <Play className="h-3 w-3" /> Resume
            </button>
          )}
          {isRunning ? (
            <button
              onClick={cancelTimelineDiffAnalysis}
              disabled={status === 'cancelling'}
              className="surface-control ui-radius-sm inline-flex h-6 items-center gap-1 border px-2 text-text-secondary disabled:opacity-50"
              title="Cancel A/B analysis"
            >
              <Square className="h-3 w-3" /> Cancel
            </button>
          ) : !changed ? (
            <button
              onClick={startTimelineDiffAnalysis}
              disabled={!canAnalyze}
              className="surface-control-elevation ui-radius-sm inline-flex h-6 items-center gap-1 border border-accent/50 px-2 text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
              title={
                canAnalyze
                  ? 'Analyze all displayed A/B frame intervals'
                  : 'Add a clip to both A and B tracks'
              }
            >
              <Play className="h-3 w-3" /> Analyze
            </button>
          ) : null}
        </div>
        <div
          role="group"
          aria-label="Highlighted interval navigation"
          className="ml-auto inline-flex shrink-0 items-center gap-1"
        >
          {(hasHighlights || pendingLikely.length > 0) && (
            <button
              type="button"
              onClick={onOpenReview}
              aria-label="Open difference review"
              className="surface-control ui-radius-sm inline-flex h-6 items-center gap-1 border border-accent/50 px-1.5 tabular-nums text-text-primary"
            >
              {hasHighlights ? `Review · ${reviewed}/${highlightCount}` : 'Start review'}
            </button>
          )}
          <TimelineDiffList />
          <button
            onClick={() => navigateTimelineDiffHighlight('previous')}
            disabled={!hasHighlights}
            className="surface-control ui-radius-sm inline-flex h-6 w-6 items-center justify-center border text-text-secondary disabled:opacity-40"
            title="Previous highlighted interval (Alt+↑)"
            aria-keyshortcuts="Alt+ArrowUp"
            aria-label="Previous highlighted interval"
          >
            <ArrowLeft className="h-3 w-3" />
          </button>
          <button
            onClick={() => navigateTimelineDiffHighlight('next')}
            disabled={!hasHighlights}
            className="surface-control ui-radius-sm inline-flex h-6 w-6 items-center justify-center border text-text-secondary disabled:opacity-40"
            title="Next highlighted interval (Alt+↓)"
            aria-keyshortcuts="Alt+ArrowDown"
            aria-label="Next highlighted interval"
          >
            <ArrowRight className="h-3 w-3" />
          </button>
        </div>
      </div>
      <div
        role="group"
        aria-label="Analysis settings"
        className={cn(
          'flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1',
          reserveSummary && 'md:@max-[752px]/timeline:min-h-15',
        )}
      >
        {showScanSummary && <span className="text-text-secondary">{highlightCount} found</span>}
        {pendingSamples > 0 && (
          <OverviewMenu key={colorThreshold} samples={pendingLikely} total={pendingSamples} />
        )}
        {pendingSamples > 0 && likelyCount >= samples.length * 0.8 && (
          <span className="text-amber-300">Check alignment, color, and timing</span>
        )}
        <label
          className="flex items-center gap-1 text-text-muted"
          title="Pixel color threshold. Updates existing results immediately."
        >
          Pixel{' '}
          <Slider
            aria-label="Pixel difference threshold"
            min={0}
            max={1}
            step={0.01}
            value={colorThreshold}
            onChange={(event) => setColorThreshold(Number(event.target.value))}
            className="w-14 shrink-0"
          />
          <span className="w-7 text-text-secondary">{colorThreshold.toFixed(2)}</span>
        </label>
        <label
          className="flex items-center gap-1 text-text-muted"
          title="Minimum differing area to highlight. Updates existing results immediately."
        >
          Area{' '}
          <Slider
            aria-label="Highlight area threshold"
            min={0}
            max={0.25}
            step={0.005}
            value={areaThreshold}
            onChange={(event) => setAreaThreshold(Number(event.target.value))}
            className="w-14 shrink-0"
          />
          <span className="w-8 text-text-secondary">{(areaThreshold * 100).toFixed(1)}%</span>
        </label>
        <label
          className="flex items-center gap-1 text-text-muted"
          title="Apply the resolution to analyze or restore a matching result."
        >
          Resolution
          <Select
            aria-label="Analysis resolution"
            value={resolution}
            onValueChange={(value) => updateResolution(value as TimelineDiffResolution)}
            options={[
              { value: 'standard', label: '640 px' },
              { value: 'detailed', label: 'Full' },
            ]}
            className="surface-control h-6 w-auto ui-radius-sm border px-1 text-[10px] text-text-secondary"
          />
        </label>
        {changed && (
          <>
            <span className="text-text-secondary">
              Applied: {activeResolution === 'standard' ? '640 px' : 'Full'}
            </span>
            <button
              type="button"
              disabled={status === 'cancelling' || !canAnalyze}
              className="surface-control ui-radius-sm border px-1.5 disabled:opacity-40"
              onClick={() => {
                setDraft(null)
                useTimelineDiffStore.getState().setResolution(resolution)
                if (!willRestore) startTimelineDiffAnalysis()
              }}
            >
              {willRestore ? 'Apply & Restore' : 'Apply & Analyze'}
            </button>
            <button
              type="button"
              className="surface-control ui-radius-sm border px-1.5"
              onClick={() => setDraft(null)}
            >
              Discard
            </button>
          </>
        )}
        <Dialog>
          <DialogTrigger className="surface-control ui-radius-sm h-6 border px-1.5 text-text-secondary">
            Legend
          </DialogTrigger>
          <DialogContent className="p-4 text-xs">
            <DialogTitle className="mb-3 text-sm">Difference lane legend</DialogTitle>
            <span className="flex flex-wrap items-center gap-1 text-text-muted">
              <i className="h-2 w-2 bg-[#ff6974]" /> Diff
              <i className="ml-1 h-1 w-2 bg-emerald-300" /> Reviewed
              <i className="ml-1 h-2 w-1 bg-orange-300" /> Held
              <i className="ml-1 h-2 w-2 bg-[#e6a23c]" /> Gap
              <i className="ml-1 h-2 w-2 bg-[#a78bfa]" /> Unsupported
              <i className="ml-1 h-2 w-2 bg-[#f87171]" /> Error
              <span>
                <i className="mr-0.5 inline-block h-2 w-1 bg-slate-400" />
                <i className="mr-1 inline-block h-2 w-1 bg-amber-300" />
                Overview sample
              </span>
            </span>

            <p className="mt-2">
              Yellow marks show likely differences. Gray marks show other samples. Click a mark or
              choose a time in Overview to pause there. Only the full scan confirms differences.
            </p>
          </DialogContent>
        </Dialog>
      </div>
    </div>
  )
}

interface OverviewItem {
  time: number
  rate: number
  thumbnail?: TimelineDiffThumbnail
}

function OverviewMenu(props: { samples: OverviewItem[]; total: number }) {
  // 確定や新着によって、選ぼうとしている行が動かないようにする。
  const [snapshot, setSnapshot] = useState<typeof props | null>(null)
  const { samples, total } = snapshot ?? props
  return (
    <DropdownMenu onOpenChange={(open) => setSnapshot(open ? props : null)}>
      <DropdownMenuTrigger
        disabled={!samples.length}
        className="surface-control ui-radius-sm inline-flex h-6 items-center gap-1 border px-1.5 text-amber-300"
        title="Pause at a likely difference while the full scan continues"
      >
        Overview: {samples.length} likely / {total} {total === 1 ? 'sample' : 'samples'}
        {samples.length > 0 && <ChevronDown className="h-3 w-3" aria-hidden="true" />}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        aria-label="Likely differences in overview samples"
        className="max-h-[min(28rem,var(--available-height))] overflow-y-auto overscroll-contain"
      >
        {snapshot?.samples.map(({ time, rate, thumbnail }) => (
          <DropdownMenuItem
            key={time}
            className="justify-between gap-3 text-xs tabular-nums"
            onClick={() => inspectTimelineDiff(time, thumbnail)}
          >
            <span className={thumbnail ? 'grid gap-0.5' : 'contents'}>
              <span>{formatTime(time)}</span>
              <span className="text-amber-300">{formatDifferenceRate(rate, 2)}</span>
            </span>
            {thumbnail && <DifferenceThumbnails thumbnail={thumbnail} size="menu" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function useScanEstimate(analyzing: boolean, scanned: number): number | null {
  const jobId = useTimelineDiffStore((state) => state.jobId)
  const previewPriorityUntil = useTimelineDiffStore((state) => state.previewPriorityUntil)
  const [estimate, setEstimate] = useState<{
    jobId: string
    previewPriorityUntil: number
    scanned: number
    seconds: number | null
  } | null>(null)

  useEffect(() => {
    if (!analyzing || !jobId || previewPriorityUntil === Infinity) return
    const samples: { time: number; frames: number }[] = []
    const timer = window.setInterval(() => {
      const time = performance.now()
      if (time < previewPriorityUntil) return
      const { completedFrames: frames, totalFrames } = useTimelineDiffStore.getState()
      samples.push({ time, frames })
      if (samples.length > 3) samples.shift()
      setEstimate({
        jobId,
        previewPriorityUntil,
        scanned: frames,
        seconds: estimateTimelineDiffSeconds(samples, totalFrames),
      })
    }, 1000)
    return () => window.clearInterval(timer)
  }, [analyzing, jobId, previewPriorityUntil])

  return analyzing &&
    estimate?.jobId === jobId &&
    estimate.previewPriorityUntil === previewPriorityUntil &&
    estimate.scanned <= scanned
    ? estimate.seconds
    : null
}
