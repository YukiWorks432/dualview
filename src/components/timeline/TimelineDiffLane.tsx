import { useEffect, useMemo, useRef, useState } from 'react'

import {
  findTimelineDiffFrameAtTime,
  findTimelineDiffSegmentAtTime,
  mapTimelineDiffIntervalToRaster,
  mergeTimelineDiffRasterInterval,
  type TimelineDiffFrameScore,
} from '../../lib/media/timelineDiff'
import { unconfirmedTimelineDiffFrames } from '../../lib/media/timelineDiffParallel'
import { usePlaybackStore } from '../../stores/playbackStore'
import { useTimelineDiffStore } from '../../stores/timelineDiffStore'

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
    frameCount: 0,
    hasPreview: false,
  })
  const pixelKindsRef = useRef(new Uint8Array(0))
  const releasedPointer = useRef<ReturnType<typeof pointerPosition> | null>(null)
  const currentTime = usePlaybackStore((state) => state.currentTime)
  const seek = usePlaybackStore((state) => state.seek)
  const [pointer, setPointer] = useState<{ x: number; width: number; pixels: number } | null>(null)
  const colorThreshold = useTimelineDiffStore((state) => state.colorThreshold)
  const sourceFingerprint = useTimelineDiffStore((state) => state.sourceFingerprint)
  const areaThreshold = useTimelineDiffStore((state) => state.areaThreshold)
  const status = useTimelineDiffStore((state) => state.status)
  const frames = useTimelineDiffStore((state) => state.frames)
  const segments = useTimelineDiffStore((state) => state.segments)
  const preview = useTimelineDiffStore((state) => state.preview)
  const completed = useTimelineDiffStore((state) => state.completedFrames)
  const workerTime = useTimelineDiffStore((state) => state.workerTime)
  const provisional = useMemo(
    () => unconfirmedTimelineDiffFrames(preview, completed),
    [preview, completed],
  )
  const display = useMemo(() => frames.concat(provisional), [frames, provisional])

  function targetAt({ x, width, pixels }: NonNullable<typeof pointer>) {
    const time = Math.max(0, Math.min(duration, x / pixelsPerSecond))
    const frame = findTimelineDiffFrameAtTime(display, time)
    if (frame && isHighlighted(frame, areaThreshold)) return { time, frame }
    if (width <= 0 || x < 0 || x >= width) return { time, frame }

    const column = Math.floor((x * pixels) / width)
    const start = (column * width) / (pixels * pixelsPerSecond)
    const end = ((column + 1) * width) / (pixels * pixelsPerSecond)
    let from = 0
    let to = display.length
    while (from < to) {
      const mid = (from + to) >>> 1
      if (display[mid].endTime <= start) from = mid + 1
      else to = mid
    }
    let peak: TimelineDiffFrameScore | null = null
    let strongest = 0
    for (let i = from; i < display.length && display[i].startTime < end; i++) {
      const candidate = display[i]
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

  const hovered = pointer ? targetAt(pointer) : null
  const hoveredFrame = hovered?.frame
  const hoveredSegment = hovered ? findTimelineDiffSegmentAtTime(segments, hovered.time) : null

  const hoverTitle = hoveredFrame
    ? [
        `${hoveredFrame.startTime.toFixed(3)}–${hoveredFrame.endTime.toFixed(3)}s`,
        hoveredFrame.status === 'compared'
          ? `Frame difference: ${((hoveredFrame.differenceRate ?? 0) * 100).toFixed(2)}%`
          : `${hoveredFrame.status}: ${hoveredFrame.reason ?? 'Frame unavailable'}`,
        hoveredFrame.startTime >= (frames.at(-1)?.endTime ?? 0) ? 'Provisional' : null,
        hoveredSegment
          ? `Highlight peak: ${(hoveredSegment.maxDifferenceRate * 100).toFixed(2)}% at ${hoveredSegment.maxDifferenceTime.toFixed(3)}s`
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
        frames.length < previous.frameCount ||
        previous.hasPreview ||
        provisional.length > 0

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

      function paintRange(
        scores: TimelineDiffFrameScore[],
        from: number,
        options: { top: number; height: number; kinds: Uint8Array },
      ) {
        if (!context) return
        const { top, kinds } = options
        // 同じ列に丸められた確定済み区間の上側は上書きしない。
        const confirmedEnd =
          mapTimelineDiffIntervalToRaster(
            0,
            frames.at(-1)?.endTime ?? 0,
            pixelsPerSecond,
            width,
            pixelWidth,
          )?.endPixel ?? 0
        for (let index = from; index < scores.length; index++) {
          const frame = scores[index]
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
            const unconfirmedStart = Math.max(runStart, confirmedEnd)
            if (top > 0 && pixel > unconfirmedStart) {
              context.fillStyle = RASTER_COLORS[0]
              context.fillRect(unconfirmedStart, 0, pixel - unconfirmedStart, top)
            }
            context.fillStyle = RASTER_COLORS[runValue] ?? RASTER_COLORS[0]
            context.fillRect(runStart, top, pixel - runStart, options.height)
            runStart = pixel
            runValue = nextValue
          }
        }
      }

      paintRange(frames, needsFullDraw ? 0 : previous.frameCount, {
        top: 0,
        height,
        kinds: pixelKindsRef.current,
      })
      // 暫定範囲は下の帯に描き、上の確定済み領域と区別する。
      if (provisional.length) {
        paintRange(provisional, 0, { top: 24, height: 10, kinds: new Uint8Array(pixelWidth) })
      }

      if (needsFullDraw && frames.length === 0 && provisional.length === 0) {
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
        frameCount: frames.length,
        hasPreview: provisional.length > 0,
      }
    }

    draw()
    const observer = new ResizeObserver(draw)
    observer.observe(container)
    return () => observer.disconnect()
  }, [
    areaThreshold,
    colorThreshold,
    duration,
    frames,
    pixelsPerSecond,
    provisional,
    sourceFingerprint,
    status,
  ])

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
          const target = targetAt(position ?? pointerPosition(event))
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
      {status === 'analyzing' &&
        [
          ['main', workerTime] as const,
          ...Object.entries(preview).map(
            ([partition, range]) => [partition, range.frames.at(-1)?.endTime] as const,
          ),
        ].map(([partition, time]) =>
          time === undefined ? null : (
            <div
              key={partition}
              className="pointer-events-none absolute inset-y-0 w-0.5 -translate-x-full bg-sky-300"
              style={{ left: time * pixelsPerSecond }}
              aria-hidden="true"
            />
          ),
        )}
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
  return { x: event.clientX - rect.left, width: rect.width, pixels: event.currentTarget.width }
}

function isHighlighted(frame: TimelineDiffFrameScore, threshold: number) {
  const kind = frameRasterValue(frame, threshold)
  return kind === 2 || kind === 3
}
