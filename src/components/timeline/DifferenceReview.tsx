import {
  Check,
  Circle,
  Diamond,
  Download,
  Flag,
  MessageSquarePlus,
  Repeat,
  Square,
  Undo2,
} from 'lucide-react'
import { useId, useLayoutEffect, useRef, useState, type Ref } from 'react'

import {
  findTimelineDiffSegmentAtTime,
  type TimelineDiffSegment,
} from '../../lib/media/timelineDiff'
import { inspectTimelineDiff } from '../../lib/media/timelineDiffNavigation'
import { timelineDiffProgressLabel } from '../../lib/media/timelineDiffProgress'
import { heldReviewCsv } from '../../lib/media/timelineReview'
import { downloadBlob } from '../../lib/screenshotExport'
import { cn, formatTime } from '../../lib/utils'
import { usePlaybackStore } from '../../stores/playbackStore'
import { useTimelineDiffStore, type ReviewMark } from '../../stores/timelineDiffStore'
import { formatDifferenceRate } from './formatDifferenceRate'
import { DifferenceThumbnails } from './TimelineDiffList'

const labels = {
  candidate: ['Candidate', Diamond, 'text-amber-300'],
  pending: ['To review', Circle, 'text-text-secondary'],
  held: ['Held', Flag, 'text-orange-300'],
  reviewed: ['Reviewed', Check, 'text-emerald-300'],
} as const

type Row = {
  time: number
  rate: number
  segment?: TimelineDiffSegment
  state: keyof typeof labels
}

const filters = { all: 'All', pending: 'To review', held: 'Held' } as const
type Filter = keyof typeof filters

export function DifferenceReview() {
  const segments = useTimelineDiffStore((state) => state.segments)
  const marks = useTimelineDiffStore((state) => state.reviewMarks)
  const storageFailed = useTimelineDiffStore((state) => state.reviewBook.failed)
  const markInterval = useTimelineDiffStore((state) => state.markInterval)
  const overview = useTimelineDiffStore((state) => state.overview)
  const frames = useTimelineDiffStore((state) => state.frameTable)
  const area = useTimelineDiffStore((state) => state.areaThreshold)
  const thumbnails = useTimelineDiffStore((state) => state.thumbnails)
  const status = useTimelineDiffStore((state) => state.status)
  const message = useTimelineDiffStore((state) => state.message)
  const progress = useTimelineDiffStore(timelineDiffProgressLabel)
  const paused = useTimelineDiffStore(
    (state) =>
      state.status === 'analyzing' &&
      state.pausedForPlayback &&
      state.previewPriorityUntil === Infinity,
  )
  const scanPercent = useTimelineDiffStore((state) => state.progress)
  const loop = usePlaybackStore((state) => state.reviewLoop)
  const time = usePlaybackStore(
    (state) => state.reviewLoop?.time ?? (state.isPlaying ? null : state.currentTime),
  )
  const [filter, setFilter] = useState<Filter>('all')
  const list = useRef<HTMLDivElement>(null)
  const comment = useRef<HTMLTextAreaElement>(null)
  const listId = useId()
  const anchor = useRef<{ time: number | null; top: number; filter: Filter } | null>(null)
  const active = time === null ? null : findTimelineDiffSegmentAtTime(segments, time)
  const confirmed: Row[] = segments.map((segment) => ({
    time: segment.maxDifferenceTime,
    rate: segment.maxDifferenceRate,
    segment,
    state: marks.get(segment.startTime) ?? 'pending',
  }))
  const candidates: Row[] = []
  for (const [index, frame] of Object.entries(overview)) {
    const rate = frame.differenceRate ?? 0
    if (!frames[Number(index)] && rate > 0 && rate >= area) {
      candidates.push({ time: frame.sampleTime, rate, state: 'candidate' })
    }
  }
  const rows =
    filter === 'all'
      ? confirmed.concat(candidates).sort((a, b) => a.time - b.time)
      : confirmed.filter((row) => row.state === filter)
  const selected = rows.findIndex((row) =>
    row.segment ? row.segment === active : row.time === time,
  )
  const current = rows[selected]
  const activeId = listId + '-' + selected
  const interval = current?.segment
  const held = confirmed.filter((row) => row.state === 'held').length
  const reviewed = marks.size - held
  const pending = confirmed.length - marks.size

  // 操作と先読みで同じ順序を使う。候補と確認済みを飛ばし、末尾から先頭へ戻る。
  const upcoming: Row[] = []
  const nextState = filter === 'held' ? 'held' : 'pending'
  if (time !== null) {
    for (let step = 1; step <= rows.length && upcoming.length < 2; step++) {
      const row = rows[(selected + step) % rows.length]
      if (row !== current && row.state === nextState) upcoming.push(row)
    }
  }

  // フォーカスを一覧に置いたまま、先に届いた候補が確定区間に置き換わっても追跡する。
  useLayoutEffect(() => {
    const container = list.current
    const row = document.getElementById(activeId)
    if (!container) return
    container.style.paddingBlock = ''
    const last = container.lastElementChild
    if (!row || !(last instanceof HTMLElement)) {
      anchor.current = null
      return
    }
    const previous = anchor.current
    if (previous?.time !== time || previous.filter !== filter) {
      row.scrollIntoView({ block: 'nearest' })
    } else if (previous.top < container.clientHeight && previous.top + row.offsetHeight > 0) {
      // 候補の結合で scrollTop が縮む前の表示位置を使い、画面内の選択行だけを固定する。
      const target = row.offsetTop - previous.top
      const space = target + container.clientHeight - (last.offsetTop + last.offsetHeight)
      container.style.paddingBlock = Math.max(0, -target) + 'px ' + Math.max(0, space) + 'px'
      container.scrollTop = target
    }
    anchor.current = { time, top: row.offsetTop - container.scrollTop, filter }
  }, [activeId, selected, filter, time, rows.length])

  useLayoutEffect(() => {
    if (!loop) return
    // 保留の自動解除で一覧から外れた場合も、区間の変化を優先する。
    if (active && (active.startTime !== loop.start || active.endTime !== loop.end))
      inspectTimelineDiff(loop.time)
    else if (!interval) usePlaybackStore.getState().pause()
  }, [loop, active, interval])

  useLayoutEffect(
    () => () => {
      const playback = usePlaybackStore.getState()
      if (playback.reviewLoop) playback.pause()
    },
    [],
  )

  function toggleLoop() {
    if (loop) inspectTimelineDiff(loop.time)
    else if (interval && time !== null)
      usePlaybackStore.getState().playReviewLoop(interval.startTime, interval.endTime, time)
    list.current?.focus({ preventScroll: true })
  }

  function inspect(row: Row) {
    list.current?.focus({ preventScroll: true })
    inspectTimelineDiff(row.time)
  }

  function decide(mark: ReviewMark) {
    if (!interval) return
    if (loop) usePlaybackStore.getState().pause()
    markInterval(interval, mark)
    const next = upcoming[0]
    if (next) inspect(next)
    else if (loop) toggleLoop()
    else list.current?.focus({ preventScroll: true })
  }

  return (
    <section
      aria-label="Difference review"
      className="flex min-h-0 flex-1 flex-col gap-2 px-3 py-3 text-xs text-text-primary"
    >
      <div className="flex items-center justify-between gap-1 tabular-nums">
        <h2 className="font-semibold">
          {status === 'complete'
            ? 'Scan complete'
            : status === 'partial'
              ? 'Partial scan'
              : paused
                ? 'Scan paused'
                : status === 'analyzing'
                  ? 'Scanning'
                  : 'Scan'}
        </h2>
        <span className="text-text-secondary">
          {progress} · {confirmed.length} confirmed
        </span>
      </div>
      <div
        role="progressbar"
        aria-label="Scan progress"
        aria-valuenow={scanPercent}
        className="h-1 shrink-0 overflow-hidden rounded-full bg-surface-hover"
      >
        <div className="h-full bg-accent" style={{ width: scanPercent + '%' }} />
      </div>
      <div className="flex items-center justify-between tabular-nums">
        <span>
          {reviewed} / {confirmed.length} reviewed
        </span>
        <span className="text-amber-300">
          {candidates.length} {candidates.length === 1 ? 'candidate' : 'candidates'}
        </span>
      </div>
      <div
        className="flex h-1 shrink-0 overflow-hidden rounded-full bg-surface-hover"
        aria-hidden="true"
      >
        <div
          className="bg-emerald-400"
          style={{ width: (100 * reviewed) / (confirmed.length || 1) + '%' }}
        />
        <div
          className="bg-orange-300"
          style={{ width: (100 * held) / (confirmed.length || 1) + '%' }}
        />
      </div>
      <div className="flex gap-1">
        {(Object.keys(filters) as Filter[]).map((key) => (
          <button
            type="button"
            key={key}
            aria-pressed={filter === key}
            className="surface-control ui-radius-sm grow border px-1 py-1.5 aria-pressed:border-accent aria-pressed:text-text-primary text-text-secondary"
            onClick={() => setFilter(key)}
          >
            {filters[key]}
            {key === 'pending' ? ' ' + pending : key === 'held' ? ' ' + held : ''}
          </button>
        ))}
        <button
          type="button"
          disabled={!held}
          aria-label="Export held intervals as CSV"
          title="Export held intervals and comments as CSV"
          className="surface-control ui-radius-sm flex items-center gap-1 border px-1.5 text-text-secondary disabled:opacity-40"
          onClick={() =>
            downloadBlob(
              heldReviewCsv(segments, useTimelineDiffStore.getState().reviewBook),
              'held-intervals.csv',
            )
          }
        >
          <Download className="size-3" /> CSV
        </button>
      </div>
      <div
        ref={list}
        role="listbox"
        tabIndex={0}
        aria-label="Review differences"
        aria-keyshortcuts="Space Enter Shift+Enter ArrowDown ArrowUp"
        aria-activedescendant={current ? activeId : undefined}
        className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none] rounded-md focus-visible:outline-2 focus-visible:outline-accent"
        onScroll={(event) => {
          const row = document.getElementById(activeId)
          if (row && anchor.current) {
            anchor.current.top = row.offsetTop - event.currentTarget.scrollTop
          }
        }}
        onKeyDown={(event) => {
          if (event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing)
            return
          if (event.key === ' ' && !event.shiftKey) {
            event.preventDefault()
            if (!event.repeat && interval) toggleLoop()
          } else if (event.key === 'Escape' && loop) {
            event.preventDefault()
            toggleLoop()
          } else if (event.key === 'Enter') {
            event.preventDefault()
            if (event.repeat) return
            if (current) decide(event.shiftKey ? 'held' : 'reviewed')
            else if (rows.length) inspect(rows[0])
          } else if (rows.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault()
            const index =
              event.key === 'ArrowDown'
                ? Math.min(rows.length - 1, selected + 1)
                : selected < 0
                  ? rows.length - 1
                  : Math.max(0, selected - 1)
            inspect(rows[index])
          }
        }}
      >
        {rows.map((row, index) => {
          const [label, Icon, color] = labels[row.state]
          const thumbnail = thumbnails.get(row.time)
          return (
            <div
              key={row.segment?.startTime ?? row.time}
              role="option"
              aria-selected={selected === index}
              id={selected === index ? activeId : undefined}
              className="surface-control ui-radius-md mb-1.5 flex h-24 scroll-my-1 cursor-pointer flex-col justify-between border p-2 hover:bg-surface-hover aria-selected:border-accent aria-selected:bg-surface-hover [content-visibility:auto]"
              onClick={() => inspect(row)}
            >
              <div className="flex items-center gap-1.5 tabular-nums">
                <strong>{formatTime(row.segment?.startTime ?? row.time)}</strong>
                <span className={cn('flex items-center gap-1', color)}>
                  <Icon className="size-3" aria-hidden="true" />
                  {label}
                </span>
                <span className="ml-auto text-text-secondary">
                  {formatDifferenceRate(row.rate, 1)}
                </span>
              </div>
              {thumbnail ? (
                <DifferenceThumbnails
                  thumbnail={thumbnail}
                  size="sidebar"
                  preload={!loop && upcoming.includes(row)}
                />
              ) : (
                <span className="my-auto text-center text-text-muted">Select to preview</span>
              )}
            </div>
          )
        })}
        {!rows.length && (
          <p className="py-6 text-center text-text-muted">
            {filter === 'held'
              ? 'No held intervals.'
              : filter === 'pending'
                ? 'No unreviewed intervals.'
                : status === 'idle'
                  ? 'Add media to A and B to compare.'
                  : status === 'complete'
                    ? 'No differences at these thresholds.'
                    : (message ?? 'Looking for differences…')}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-2 border-t border-border pt-2">
        <div
          role="status"
          className="flex min-h-6 items-center justify-between gap-1 text-text-secondary tabular-nums"
        >
          {interval ? (
            <>
              <span>
                {formatTime(interval.startTime)} ·{' '}
                {(interval.endTime - interval.startTime).toFixed(3)} s
              </span>
              {current.state !== 'pending' && (
                <button
                  className="inline-flex items-center gap-1 text-text-primary"
                  onClick={() => {
                    markInterval(interval, null)
                    list.current?.focus({ preventScroll: true })
                  }}
                >
                  <Undo2 className="size-3" />
                  Reopen
                </button>
              )}
            </>
          ) : current ? (
            'Candidate · Waiting for full scan'
          ) : (
            'Select a difference to review'
          )}
        </div>
        {storageFailed && (
          <div role="alert" className="text-amber-300">
            Review storage unavailable. Changes may be lost.
          </div>
        )}
        {interval && current.state === 'held' && <HoldComment ref={comment} interval={interval} />}
        <button
          type="button"
          disabled={!interval}
          onClick={toggleLoop}
          aria-pressed={!!loop}
          className="surface-control ui-radius-sm flex h-7 items-center justify-center gap-1.5 border aria-pressed:border-accent disabled:opacity-50"
        >
          {loop ? <Square className="size-3" /> : <Repeat className="size-3.5" />}
          {loop ? 'Stop loop' : 'Loop ±0.5 s'}{' '}
          <kbd className="ml-1 text-[10px] text-text-muted">Space</kbd>
        </button>
        <div className="flex gap-1.5">
          <button
            type="button"
            disabled={!interval}
            onClick={() => decide('reviewed')}
            className="ui-radius-md flex grow items-center justify-center gap-1 bg-primary px-2 py-2 font-medium text-primary-foreground disabled:opacity-50"
          >
            <Check className="size-3.5" aria-hidden="true" />
            Review &amp; next
          </button>
          <button
            type="button"
            disabled={!interval}
            onClick={() => decide('held')}
            className="surface-control ui-radius-md flex grow items-center justify-center gap-1 border px-2 py-2 disabled:opacity-50"
          >
            <Flag className="size-3.5" aria-hidden="true" />
            Hold
          </button>
          <button
            type="button"
            disabled={!interval}
            aria-label="Hold and comment"
            title="Hold and comment"
            className="surface-control ui-radius-md border px-2 disabled:opacity-50"
            onClick={() => {
              if (!interval) return
              if (loop) inspectTimelineDiff(loop.time)
              markInterval(interval, 'held')
              if (filter === 'pending') setFilter('held')
              requestAnimationFrame(() => comment.current?.focus())
            }}
          >
            <MessageSquarePlus className="size-3.5" />
          </button>
        </div>
        <div className="text-center text-[10px] text-text-muted">
          Enter · Review &amp; next　 Shift+Enter · Hold
        </div>
      </div>
    </section>
  )
}

// コメント入力中は長い差分一覧を描画し直さない。
function HoldComment({
  ref,
  interval,
}: {
  ref: Ref<HTMLTextAreaElement>
  interval: TimelineDiffSegment
}) {
  const comment = useTimelineDiffStore(
    (state) => state.reviewBook.entries.get(interval.startTime)?.comment,
  )
  return (
    <textarea
      ref={ref}
      rows={2}
      aria-label="Hold comment"
      placeholder="Add a comment…"
      className="ui-radius-sm resize-none border border-border bg-surface-hover px-2 py-1 focus-visible:outline-accent"
      value={comment ?? ''}
      onChange={(event) =>
        useTimelineDiffStore.getState().markInterval(interval, 'held', event.target.value)
      }
    />
  )
}
