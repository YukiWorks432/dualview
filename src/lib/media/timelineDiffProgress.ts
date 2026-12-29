export function timelineDiffProgressPercent(scanned: number, total: number): number {
  return total > 0 ? Math.min(99, Math.floor((scanned * 100) / total)) : 0
}

export function timelineDiffProgressLabel(state: { progress: number; completedFrames: number }) {
  return state.progress === 0 && state.completedFrames > 0 ? '<1%' : `${state.progress}%`
}

export function formatTimelineDiffEstimate(seconds: number) {
  return seconds >= 120 ? `${Math.round(seconds / 60)} min` : `${seconds} s`
}

interface ScanSample {
  time: number
  frames: number
}

export function estimateTimelineDiffSeconds(samples: ScanSample[], total: number): number | null {
  const [first, middle, last] = samples
  if (!first || !middle || !last || last.frames >= total) return null
  const earlyRate = (middle.frames - first.frames) / (middle.time - first.time)
  const lateRate = (last.frames - middle.frames) / (last.time - middle.time)
  if (
    Math.min(earlyRate, lateRate) <= 0 ||
    Math.max(earlyRate, lateRate) > 2 * Math.min(earlyRate, lateRate)
  ) {
    return null
  }
  const rate = (last.frames - first.frames) / (last.time - first.time)
  return Math.max(1, Math.round((total - last.frames) / (rate * 1000)))
}
