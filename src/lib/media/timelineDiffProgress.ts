import type { TimelineDiffRange } from './timelineDiffParallel'

export function timelineDiffProgressPercent(scanned: number, total: number): number {
  return total > 0 ? Math.min(99, Math.floor((scanned * 100) / total)) : 0
}

export function countScannedTimelineDiffFrames(
  completed: number,
  preview: Record<number, TimelineDiffRange>,
): number {
  let scanned = completed
  let end = completed
  for (const { startIndex, frames } of Object.values(preview).sort(
    (a, b) => a.startIndex - b.startIndex,
  )) {
    const rangeEnd = startIndex + frames.length
    scanned += Math.max(0, rangeEnd - Math.max(end, startIndex))
    end = Math.max(end, rangeEnd)
  }
  return scanned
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
