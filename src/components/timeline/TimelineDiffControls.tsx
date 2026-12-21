import { ArrowLeft, ArrowRight, Loader2, Play, Square } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

import {
  cancelTimelineDiffAnalysis,
  canRestoreTimelineDiffSettings,
  resumeTimelineDiffAnalysis,
  startTimelineDiffAnalysis,
} from '../../hooks/useTimelineDiff'
import { buildTimelineDiffSegments } from '../../lib/media/timelineDiff'
import { navigateTimelineDiffHighlight } from '../../lib/media/timelineDiffNavigation'
import { unconfirmedTimelineDiffFrames } from '../../lib/media/timelineDiffParallel'
import {
  countScannedTimelineDiffFrames,
  estimateTimelineDiffSeconds,
} from '../../lib/media/timelineDiffProgress'
import { useTimelineDiffStore, type TimelineDiffResolution } from '../../stores/timelineDiffStore'
import { useTimelineStore } from '../../stores/timelineStore'
import { Slider } from '../ui'
import { Select } from '../ui/select'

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

export function TimelineDiffControls() {
  const tracks = useTimelineStore((state) => state.tracks)
  const canResume = useTimelineDiffStore((state) => state.canResume)
  const activeColor = useTimelineDiffStore((state) => state.colorThreshold)
  const activeResolution = useTimelineDiffStore((state) => state.resolution)
  const fingerprint = useTimelineDiffStore((state) => state.sourceFingerprint)
  const [draft, setDraft] = useState<{
    fingerprint: string
    color: number
    resolution: TimelineDiffResolution
  } | null>(null)
  // プロジェクト・素材・設定が切り替わったら候補を破棄する。
  if (draft && draft.fingerprint !== fingerprint) setDraft(null)
  const currentDraft = draft?.fingerprint === fingerprint ? draft : null
  const colorThreshold = currentDraft?.color ?? activeColor
  const resolution = currentDraft?.resolution ?? activeResolution
  const changed = colorThreshold !== activeColor || resolution !== activeResolution
  const willRestore = changed && canRestoreTimelineDiffSettings(colorThreshold, resolution)
  const updateDraft = (color: number, resolution: TimelineDiffResolution) => {
    if (fingerprint) setDraft({ fingerprint, color, resolution })
    else useTimelineDiffStore.getState().applySettings(color, resolution)
  }
  const areaThreshold = useTimelineDiffStore((state) => state.areaThreshold)
  const setAreaThreshold = useTimelineDiffStore((state) => state.setAreaThreshold)
  const status = useTimelineDiffStore((state) => state.status)
  const message = useTimelineDiffStore((state) => state.message)
  const progress = useTimelineDiffStore((state) => state.progress)
  const confirmed = useTimelineDiffStore((state) => state.segments)
  const preview = useTimelineDiffStore((state) => state.preview)
  const completed = useTimelineDiffStore((state) => state.completedFrames)
  const total = useTimelineDiffStore((state) => state.totalFrames)
  const elapsedSeconds = useTimelineDiffStore((state) => state.elapsedSeconds)
  const scanned = countScannedTimelineDiffFrames(completed, preview)
  const scannedProgress =
    status === 'complete' ? 100 : total > 0 ? Math.min(99, Math.floor((scanned / total) * 100)) : 0
  const secondsLeft = useScanEstimate(status === 'analyzing', scanned)
  const provisional = useMemo(
    () =>
      buildTimelineDiffSegments(unconfirmedTimelineDiffFrames(preview, completed), areaThreshold),
    [preview, completed, areaThreshold],
  )
  const hasHighlights = confirmed.length > 0 || provisional.length > 0
  const canAnalyze =
    (tracks.find((track) => track.type === 'a')?.clips.length ?? 0) > 0 &&
    (tracks.find((track) => track.type === 'b')?.clips.length ?? 0) > 0
  const isRunning = status === 'analyzing' || status === 'cancelling'
  const showScanSummary = isRunning || status === 'complete' || status === 'partial'

  return (
    <div
      data-marquee-ignore
      role="group"
      aria-label="Timeline difference controls"
      className="flex shrink-0 flex-col gap-1 border-b border-border bg-surface px-2 py-1 text-[10px] whitespace-nowrap min-[640px]:h-9 min-[640px]:flex-row min-[640px]:items-center min-[640px]:gap-2 min-[640px]:py-0"
    >
      <div className="flex min-w-0 items-center gap-2 min-[640px]:shrink-0">
        <div
          role="group"
          aria-label="Analysis actions"
          className="flex min-w-0 items-center gap-2 overflow-x-auto [&>*]:shrink-0"
        >
          <span className="font-medium text-text-secondary">A/B difference</span>
          <span className="text-text-muted" title={message ?? undefined}>
            {statusLabel(status)}
          </span>
          {showScanSummary && (
            <span className="text-text-muted" title={`${progress}% confirmed from the start`}>
              Scanned {scannedProgress}%{secondsLeft !== null && ` · about ${secondsLeft} s left`}
              {status === 'complete' &&
                elapsedSeconds !== null &&
                ` · ${elapsedSeconds.toFixed(1)} s`}
            </span>
          )}
          {status === 'analyzing' && <Loader2 className="h-3 w-3 animate-spin text-accent" />}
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
        className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto [&>*]:shrink-0"
      >
        {showScanSummary && (
          <span
            className="text-text-secondary"
            title={provisional.length ? 'Provisional highlights may change.' : undefined}
          >
            {confirmed.length + provisional.length} found
            {provisional.length > 0 && ` (${provisional.length} provisional)`}
          </span>
        )}
        <label
          className="flex items-center gap-1 text-text-muted"
          title="Pixel color threshold. Apply to analyze or restore a matching result."
        >
          Pixel{' '}
          <Slider
            aria-label="Pixel difference threshold"
            min={0}
            max={1}
            step={0.01}
            value={colorThreshold}
            onChange={(event) => updateDraft(Number(event.target.value), resolution)}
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
            onValueChange={(value) => updateDraft(colorThreshold, value as TimelineDiffResolution)}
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
              Applied: {activeColor.toFixed(2)} ·{' '}
              {activeResolution === 'standard' ? '640 px' : 'Full'}
            </span>
            <button
              type="button"
              disabled={status === 'cancelling' || !canAnalyze}
              className="surface-control ui-radius-sm border px-1.5 disabled:opacity-40"
              onClick={() => {
                setDraft(null)
                useTimelineDiffStore.getState().applySettings(colorThreshold, resolution)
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
        <span
          className="flex items-center gap-1 text-text-muted"
          aria-label="Difference lane legend"
        >
          <i className="h-2 w-2 bg-[#ff6974]" /> Diff
          <i className="ml-1 h-2 w-2 bg-[#e6a23c]" /> Gap
          <i className="ml-1 h-2 w-2 bg-[#a78bfa]" /> Unsupported
          <i className="ml-1 h-2 w-2 bg-[#f87171]" /> Error
        </span>
      </div>
    </div>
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
      const { completedFrames, preview, totalFrames } = useTimelineDiffStore.getState()
      const frames = countScannedTimelineDiffFrames(completedFrames, preview)
      if (frames < (samples.at(-1)?.frames ?? 0)) samples.length = 0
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
