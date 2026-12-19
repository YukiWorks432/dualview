const niceIntervals = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]

export function timelineRulerMarkers(
  duration: number,
  pixelsPerSecond: number,
  left: number,
  width: number,
  frameRate: number,
) {
  const majorInterval = niceIntervals.find((interval) => interval >= 100 / pixelsPerSecond) ?? 600
  const minorInterval =
    niceIntervals.find(
      (interval) => interval >= 25 / pixelsPerSecond && interval < majorInterval,
    ) ?? majorInterval / 4
  const minorStep = pixelsPerSecond / frameRate >= 8 ? 1 : Math.ceil(minorInterval * frameRate)
  const first = Math.max(0, (left / pixelsPerSecond) * frameRate)
  const last = Math.floor(
    Math.min(duration, (left + width) / pixelsPerSecond + majorInterval) * frameRate + 0.000001,
  )
  const majorRate = pixelsPerSecond > 200 ? Math.max(1, Math.round(frameRate)) : frameRate
  const frames = new Map<number, boolean>()
  for (let frame = Math.floor(first / minorStep) * minorStep; frame <= last; frame += minorStep) {
    frames.set(frame, false)
  }

  // Generate each major mark from its index, then align it to the closest frame.
  const majorStep = majorInterval * majorRate
  for (let index = Math.floor(first / majorStep); ; index++) {
    const frame = Math.round(index * majorStep)
    if (frame > last) break
    frames.set(frame, true)
  }
  return [...frames]
    .sort(([a], [b]) => a - b)
    .map(([frame, major]) => ({ frame, time: frame / frameRate, major }))
}

export function formatTimelineRulerFrame(frame: number, frameRate: number): string {
  const nominal = Math.max(1, Math.round(frameRate))
  return `${Math.floor(frame / nominal)}:${String(frame % nominal).padStart(2, '0')}`
}
