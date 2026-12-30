import { List } from 'lucide-react'
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'

import { requestTimelineDiffThumbnails } from '../../hooks/useTimelineDiff'
import { inspectTimelineDiff } from '../../lib/media/timelineDiffNavigation'
import { timelineDiffProgressLabel } from '../../lib/media/timelineDiffProgress'
import type { TimelineDiffThumbnail } from '../../lib/media/timelineDiffThumbnails'
import { cn } from '../../lib/utils'
import { usePlaybackStore } from '../../stores/playbackStore'
import { useTimelineDiffStore } from '../../stores/timelineDiffStore'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '../ui/dialog'
import { formatDifferenceRate } from './formatDifferenceRate'

const pageSize = 8
const controlClass =
  'surface-control ui-radius-sm border px-2 py-1 text-text-secondary disabled:opacity-40'

export function TimelineDiffList() {
  const dialog = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        className="surface-control ui-radius-sm inline-flex h-6 items-center gap-1 border px-1.5 text-text-secondary"
        aria-label="Difference list"
      >
        <List className="h-3 w-3" aria-hidden="true" />
        Differences
      </DialogTrigger>
      <DialogContent
        ref={dialog}
        initialFocus={() => {
          const current = dialog.current?.querySelector<HTMLButtonElement>('[aria-current="true"]')
          current?.scrollIntoView({ block: 'nearest' })
          return current ?? true
        }}
        className="flex max-h-[calc(100dvh-2rem)] flex-col gap-3 p-3"
      >
        <DialogTitle className="pr-9 text-sm font-medium">Difference list</DialogTitle>
        {open && <DifferenceListRows onSelect={() => setOpen(false)} />}
      </DialogContent>
    </Dialog>
  )
}

function DifferenceListRows({ onSelect }: { onSelect: () => void }) {
  const segments = useTimelineDiffStore((state) => state.segments)
  const status = useTimelineDiffStore((state) => state.status)
  const fingerprint = useTimelineDiffStore((state) => state.sourceFingerprint)
  const colorThreshold = useTimelineDiffStore((state) => state.colorThreshold)
  const thumbnails = useTimelineDiffStore((state) => state.thumbnails)
  const progress = useTimelineDiffStore(timelineDiffProgressLabel)
  const message = useTimelineDiffStore((state) => state.message)
  const [selectedTime] = useState(() => usePlaybackStore.getState().currentTime)
  const [requestedPage, setPage] = useState(() =>
    Math.floor(
      Math.max(
        0,
        segments.findIndex((segment) => segment.maxDifferenceTime === selectedTime),
      ) / pageSize,
    ),
  )
  const list = useRef<HTMLOListElement>(null)
  const changedPage = useRef(false)
  const lastPage = Math.max(0, Math.ceil(segments.length / pageSize) - 1)
  const page = Math.min(lastPage, requestedPage)
  const rows = segments.slice(page * pageSize, (page + 1) * pageSize)
  const timeKey = rows.map((segment) => segment.maxDifferenceTime).join(',')
  const [unavailable, setUnavailable] = useState<{ key: string; times: number[] }>()
  const requestKey = JSON.stringify([fingerprint, colorThreshold, timeKey])

  useLayoutEffect(() => {
    if (!fingerprint || !timeKey) return
    const store = useTimelineDiffStore.getState()
    store.setDisplayedThumbnailTimes(timeKey.split(',').map(Number))
    return () => store.setDisplayedThumbnailTimes([])
  }, [fingerprint, timeKey])

  useEffect(() => {
    if (!fingerprint || !timeKey) return
    const { displayedThumbnailTimes, thumbnails } = useTimelineDiffStore.getState()
    const missing = [...displayedThumbnailTimes].filter((time) => !thumbnails.has(time))
    if (!missing.length) return
    return requestTimelineDiffThumbnails(fingerprint, missing, (time) => {
      setUnavailable((previous) => ({
        key: requestKey,
        times: [...(previous?.key === requestKey ? previous.times : []), time],
      }))
    })
  }, [fingerprint, timeKey, requestKey])

  useLayoutEffect(() => {
    const element = list.current
    if (!element) return
    if (!changedPage.current) return
    element.scrollTop = 0
    element.querySelector('button')?.focus({ preventScroll: true })
  }, [page])

  const summary = {
    idle: 'Not analyzed. Add clips to A and B and run Analyze.',
    analyzing: 'Analysis in progress',
    cancelling: 'Stopping analysis',
    partial: 'Partial results',
    complete: 'Analysis complete',
    stale: 'Outdated results',
    unsupported: 'Unsupported',
    error: 'Analysis failed',
  }[status]
  const showProgress = status === 'partial' || status === 'analyzing' || status === 'cancelling'
  return (
    <>
      <p className="text-xs text-text-secondary" role="status">
        {summary}
        {showProgress && ` · Scanned ${progress}`}
        {(segments.length > 0 || showProgress || status === 'complete') &&
          ` · ${segments.length} highlighted ${segments.length === 1 ? 'interval' : 'intervals'}`}
        {message && status !== 'complete' && <span className="block">{message}</span>}
      </p>
      {rows.length ? (
        <ol
          ref={list}
          aria-label="Highlighted intervals"
          className="min-h-0 space-y-2 overflow-y-auto pr-1"
        >
          {rows.map((segment) => {
            const time = segment.maxDifferenceTime
            const thumbnail = thumbnails.get(time)
            const failed = unavailable?.key === requestKey && unavailable.times.includes(time)
            return (
              <li key={segment.startTime}>
                <button
                  type="button"
                  className="surface-control ui-radius-sm flex w-full flex-col gap-2 border p-2 text-left text-xs text-text-primary hover:bg-surface-hover aria-current:border-accent"
                  aria-current={time === selectedTime || undefined}
                  onClick={() => {
                    inspectTimelineDiff(time)
                    onSelect()
                  }}
                >
                  <span className="flex flex-wrap gap-x-3 gap-y-1">
                    <span>Start {segment.startTime.toFixed(3)} s</span>
                    <span>Duration {(segment.endTime - segment.startTime).toFixed(3)} s</span>
                    <span>Peak {formatDifferenceRate(segment.maxDifferenceRate, 1)}</span>
                  </span>
                  {thumbnail ? (
                    <DifferenceThumbnails thumbnail={thumbnail} />
                  ) : (
                    <span className="h-[83px] text-text-muted">
                      {failed ? 'Thumbnails unavailable' : 'Loading thumbnails…'}
                    </span>
                  )}
                </button>
              </li>
            )
          })}
        </ol>
      ) : status === 'complete' ? (
        <p className="text-xs text-text-muted">
          No highlighted intervals at the current thresholds.
        </p>
      ) : null}
      {lastPage > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <button
            type="button"
            className={controlClass}
            disabled={page === 0}
            onClick={() => {
              changedPage.current = true
              setPage(page - 1)
            }}
          >
            Previous page
          </button>
          <span>
            {page + 1} / {lastPage + 1}
          </span>
          <button
            type="button"
            className={controlClass}
            disabled={page === lastPage}
            onClick={() => {
              changedPage.current = true
              setPage(page + 1)
            }}
          >
            Next page
          </button>
        </div>
      )}
    </>
  )
}

export const DifferenceThumbnails = memo(function DifferenceThumbnails({
  thumbnail,
  compact = false,
}: {
  thumbnail: TimelineDiffThumbnail
  compact?: boolean
}) {
  return (
    <span
      className={cn('grid grid-cols-3', compact ? 'w-[min(16rem,50vw)] gap-1' : 'w-full gap-2')}
    >
      {['A', 'B', 'Difference mask'].map((label, index) => (
        <span key={label} className="grid gap-1 text-[10px] text-text-secondary">
          <img
            ref={(image) => {
              if (!image) return
              const url = URL.createObjectURL(thumbnail.images[index])
              image.src = url
              return () => URL.revokeObjectURL(url)
            }}
            alt={label}
            loading={compact ? 'lazy' : 'eager'}
            className={cn('w-full bg-black/30 object-contain', compact ? 'h-10' : 'h-16')}
          />
          <span aria-hidden="true">{compact && index === 2 ? 'Mask' : label}</span>
        </span>
      ))}
    </span>
  )
})
