import { useEffect, useRef, useState } from 'react'

import {
  findTimelineDiffFrameAtTime,
  findTimelineDiffSegmentAtTime,
  mapTimelineDiffIntervalToRaster,
  mergeTimelineDiffRasterInterval,
  type TimelineDiffFrameScore,
} from '../../lib/media/timelineDiff'
import { inspectTimelineDiff } from '../../lib/media/timelineDiffNavigation'
import { usePlaybackStore } from '../../stores/playbackStore'
import { useTimelineDiffStore } from '../../stores/timelineDiffStore'
import { formatDifferenceRate } from './formatDifferenceRate'

interface TimelineDiffLaneProps {
  duration: number
  pixelsPerSecond: number
}

const STATUS_COLORS = {
  missing: '#e6a23c',
  unsupported: '#a78bfa',
  error: '#f87171',
} as const

const RASTER_COLORS = [
  '#18212a',
  '#35434d',
  '#bc3944',
  '#f04452',
  STATUS_COLORS.missing,
  STATUS_COLORS.unsupported,
  STATUS_COLORS.error,
] as const

function frameRasterValue(frame: TimelineDiffFrameScore, areaThreshold: number): number {
  if (frame.status === 'compared') {
    const rate = frame.differenceRate ?? 0
    if (rate <= 0 || rate < areaThreshold) return 1
    return rate >= Math.max(areaThreshold * 3, 0.2) ? 3 : 2
  }

  switch (frame.status) {
    case 'missing':
      return 4
    case 'unsupported':
      return 5
    case 'error':
      return 6
  }
  return 0
}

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

export function TimelineDiffLane({ duration, pixelsPerSecond }: TimelineDiffLaneProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const lastDrawRef = useRef({
    key: '',
    sourceFingerprint: null as string | null,
    frames: [] as TimelineDiffFrameScore[],
  })
  const pixelKindsRef = useRef(new Uint8Array(0))
  const releasedPointer = useRef<ReturnType<typeof pointerPosition> | null>(null)
  const currentTime = usePlaybackStore((state) => state.currentTime)
  const seek = usePlaybackStore((state) => state.seek)
  const [pointer, setPointer] = useState<ReturnType<typeof pointerPosition> | null>(null)
  const colorThreshold = useTimelineDiffStore((state) => state.colorThreshold)
  const sourceFingerprint = useTimelineDiffStore((state) => state.sourceFingerprint)
  const areaThreshold = useTimelineDiffStore((state) => state.areaThreshold)
  const status = useTimelineDiffStore((state) => state.status)
  const frames = useTimelineDiffStore((state) => state.frames)
  const frameTable = useTimelineDiffStore((state) => state.frameTable)
  const overview = useTimelineDiffStore((state) => state.overview)
  const reviews = useTimelineDiffStore((state) => state.reviewMarks)
  const segments = useTimelineDiffStore((state) => state.segments)
  const workerTimes = useTimelineDiffStore((state) => state.workerTimes)

  function targetAt({ x, width, pixels }: NonNullable<typeof pointer>) {
    const time = Math.max(0, Math.min(duration, x / pixelsPerSecond))
    const frame = findTimelineDiffFrameAtTime(frames, time)
    if (frame && isHighlighted(frame, areaThreshold)) return { time, frame }
    if (width <= 0 || x < 0 || x >= width) return { time, frame }

    const column = Math.floor((x * pixels) / width)
    const start = (column * width) / (pixels * pixelsPerSecond)
    const end = ((column + 1) * width) / (pixels * pixelsPerSecond)
    let from = 0
    let to = frames.length
    while (from < to) {
      const mid = (from + to) >>> 1
      if (frames[mid].endTime <= start) from = mid + 1
      else to = mid
    }
    let peak: TimelineDiffFrameScore | null = null
    let strongest = 0
    for (let i = from; i < frames.length && frames[i].startTime < end; i++) {
      const candidate = frames[i]
      const kind = frameRasterValue(candidate, areaThreshold)
      strongest = Math.max(strongest, kind)
      if (kind !== 2 && kind !== 3) continue
      if (
        !peak ||
        candidate.differenceRate! > peak.differenceRate! ||
        (candidate.differenceRate === peak.differenceRate &&
          Math.abs(candidate.sampleTime - time) < Math.abs(peak.sampleTime - time))
      ) {
        peak = candidate
      }
    }
    return peak && strongest < 4 ? { time: peak.sampleTime, frame: peak } : { time, frame }
  }

  const pendingOverview = Object.entries(overview).filter(([index]) => !frameTable[Number(index)])
  const hovered = pointer ? targetAt(pointer) : null
  function overviewAt({ x, y }: NonNullable<typeof pointer>) {
    if (y > 6) return
    let nearest: TimelineDiffFrameScore | undefined
    let distance = 2
    for (const [, frame] of pendingOverview) {
      const dx = Math.abs(frame.sampleTime * pixelsPerSecond - x)
      if (dx <= distance) {
        nearest = frame
        distance = dx
      }
    }
    return nearest
  }
  const hoveredOverview = pointer && overviewAt(pointer)
  const hoveredFrame = hovered?.frame
  const hoveredSegment = hovered ? findTimelineDiffSegmentAtTime(segments, hovered.time) : null

  const hoverTitle = hoveredOverview
    ? `Overview sample at ${hoveredOverview.sampleTime.toFixed(3)}s · ${formatDifferenceRate(hoveredOverview.differenceRate ?? 0, 2)} differing area · Click to pause here`
    : hoveredFrame
      ? [
          `${hoveredFrame.startTime.toFixed(3)}–${hoveredFrame.endTime.toFixed(3)}s`,
          hoveredFrame.status === 'compared'
            ? `Frame difference: ${formatDifferenceRate(hoveredFrame.differenceRate ?? 0, 2)}`
            : `${hoveredFrame.status}: ${hoveredFrame.reason ?? 'Frame unavailable'}`,
          hoveredSegment
            ? `Highlight peak: ${formatDifferenceRate(hoveredSegment.maxDifferenceRate, 2)} at ${hoveredSegment.maxDifferenceTime.toFixed(3)}s`
            : null,
        ]
          .filter(Boolean)
          .join(' · ')
      : 'Hover for frame interval details. Click to seek.'

  useEffect(() => {
    const canvas = canvasRef.current
    const container = canvas?.parentElement
    if (!canvas || !container) return

    const draw = () => {
      const { width } = container.getBoundingClientRect()
      if (width <= 0) return
      const height = 34
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const pixelWidth = Math.max(1, Math.min(32768, Math.ceil(width * dpr)))
      const key = [
        width,
        dpr,
        duration,
        pixelsPerSecond,
        colorThreshold,
        areaThreshold,
        status,
      ].join(':')
      const previous = lastDrawRef.current
      const needsFullDraw =
        previous.key !== key ||
        previous.sourceFingerprint !== sourceFingerprint ||
        frames.length < previous.frames.length ||
        (previous.frames.length > 0 &&
          (frames[0] !== previous.frames[0] ||
            frames[previous.frames.length - 1] !== previous.frames.at(-1)))

      if (canvas.width !== pixelWidth || canvas.height !== Math.ceil(height * dpr)) {
        canvas.width = pixelWidth
        canvas.height = Math.ceil(height * dpr)
      }
      if (needsFullDraw) pixelKindsRef.current = new Uint8Array(pixelWidth)
      const context = canvas.getContext('2d')
      if (!context) return
      context.setTransform(1, 0, 0, dpr, 0, 0)

      if (needsFullDraw) {
        const tile = document.createElement('canvas')
        tile.width = tile.height = 8
        const hatch = tile.getContext('2d')
        context.fillStyle = RASTER_COLORS[0]
        if (hatch) {
          hatch.fillStyle = RASTER_COLORS[0]
          hatch.fillRect(0, 0, 8, 8)
          hatch.fillStyle = '#2a3540'
          for (let y = 0; y < 8; y++) {
            hatch.fillRect(7 - y, y, 1, 1)
          }
          context.fillStyle = context.createPattern(tile, 'repeat') ?? RASTER_COLORS[0]
        }
        context.fillRect(0, 0, pixelWidth, height)
      }

      const kinds = pixelKindsRef.current
      for (let index = needsFullDraw ? 0 : previous.frames.length; index < frames.length; index++) {
        const frame = frames[index]
        const range = mapTimelineDiffIntervalToRaster(
          frame.startTime,
          frame.endTime,
          pixelsPerSecond,
          width,
          pixelWidth,
        )
        if (
          !range ||
          !mergeTimelineDiffRasterInterval(
            kinds,
            range.startPixel,
            range.endPixel,
            frameRasterValue(frame, areaThreshold),
          )
        )
          continue

        let runStart = range.startPixel
        let runValue = kinds[runStart]
        for (let pixel = range.startPixel + 1; pixel <= range.endPixel; pixel++) {
          const nextValue = pixel < range.endPixel ? kinds[pixel] : -1
          if (nextValue === runValue) continue
          context.fillStyle = RASTER_COLORS[runValue] ?? RASTER_COLORS[0]
          context.fillRect(runStart, 0, pixel - runStart, height)
          runStart = pixel
          runValue = nextValue
        }
      }

      if (needsFullDraw && frames.length === 0) {
        context.fillStyle = '#84909b'
        context.font = '11px system-ui'
        context.textAlign = 'center'
        const emptyMessage =
          status === 'idle'
            ? 'Run A/B analysis to mark differences, gaps, and unsupported intervals'
            : statusLabel(status)
        context.fillText(emptyMessage, pixelWidth / 2, 21)
      }

      lastDrawRef.current = {
        key,
        sourceFingerprint,
        frames,
      }
    }

    draw()
    const observer = new ResizeObserver(draw)
    observer.observe(container)
    return () => observer.disconnect()
  }, [areaThreshold, colorThreshold, duration, frames, pixelsPerSecond, sourceFingerprint, status])

  return (
    <div
      data-marquee-ignore
      className="relative border-b border-border"
      style={{ width: duration * pixelsPerSecond, minWidth: '100%' }}
      onClick={(event) => event.stopPropagation()}
    >
      <canvas
        ref={canvasRef}
        className="block h-[34px] w-full cursor-crosshair"
        onClick={(event) => {
          event.stopPropagation()
          // Chromium の click では座標が整数になるため、直前の pointerup から列を選ぶ。
          const position = event.detail > 0 ? releasedPointer.current : null
          releasedPointer.current = null
          const at = position ?? pointerPosition(event)
          const sample = overviewAt(at)
          if (sample) return inspectTimelineDiff(sample.sampleTime)
          const target = targetAt(at)
          const exact = Boolean(target.frame && isHighlighted(target.frame, areaThreshold))
          seek(target.time, { exact })
        }}
        onPointerDown={() => {
          releasedPointer.current = null
        }}
        onPointerUp={(event) => {
          if (event.button === 0) releasedPointer.current = pointerPosition(event)
        }}
        onPointerMove={(event) => setPointer(pointerPosition(event))}
        onPointerLeave={() => setPointer(null)}
        role="img"
        aria-label="Read-only A/B difference lane. Click to seek the shared timeline."
        title={hoverTitle}
      />
      {reviews.size > 0 &&
        segments.map((segment) => {
          const mark = reviews.get(segment.startTime)
          if (!mark) return null
          return (
            <span
              key={segment.startTime}
              aria-hidden="true"
              className={
                mark === 'held'
                  ? 'pointer-events-none absolute bottom-0 h-2.5 rounded-t-sm bg-orange-300'
                  : 'pointer-events-none absolute bottom-0 h-1 bg-emerald-300'
              }
              style={{
                left: segment.startTime * pixelsPerSecond,
                width: Math.max(2, (segment.endTime - segment.startTime) * pixelsPerSecond),
              }}
            />
          )
        })}
      {pendingOverview.map(([index, frame]) => {
        const likely = isHighlighted(frame, areaThreshold)
        return (
          <div
            key={index}
            data-overview-sample={frame.sampleTime}
            data-overview-likely={likely}
            className={`pointer-events-none absolute top-0 h-1.5 w-0.5 -translate-x-1/2 ${likely ? 'bg-amber-300' : 'bg-slate-400'}`}
            style={{ left: frame.sampleTime * pixelsPerSecond }}
            aria-hidden="true"
          />
        )
      })}
      {status === 'analyzing' &&
        Object.entries(workerTimes).map(([worker, time]) => (
          <div
            key={worker}
            className="pointer-events-none absolute inset-y-0 w-0.5 -translate-x-full bg-sky-300"
            style={{ left: time * pixelsPerSecond }}
            aria-hidden="true"
          />
        ))}
      <div
        className="absolute top-0 bottom-0 z-10 w-px bg-white pointer-events-none"
        style={{ left: currentTime * pixelsPerSecond }}
        aria-hidden="true"
      />
    </div>
  )
}

function pointerPosition(event: React.MouseEvent<HTMLCanvasElement>) {
  const rect = event.currentTarget.getBoundingClientRect()
  return {
    x: event.clientX - rect.left,
    y: event.clientY - rect.top,
    width: rect.width,
    pixels: event.currentTarget.width,
  }
}

function isHighlighted(frame: TimelineDiffFrameScore, threshold: number) {
  const kind = frameRasterValue(frame, threshold)
  return kind === 2 || kind === 3
}
