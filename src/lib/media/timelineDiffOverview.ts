import type { TimelineClip } from '../../types'
import { findActiveClip } from './timeline'
import { getFrameRequest, type FrameRequest } from './timelineDiffFrameReader'
import type { SourceMetadata } from './timelineDiffParallel'

interface OverviewCandidate {
  index: number
  clipA: TimelineClip
  clipB: TimelineClip
  a: FrameRequest
  b: FrameRequest
  cost: number
}

export function selectTimelineDiffOverview(
  clipsA: readonly TimelineClip[],
  clipsB: readonly TimelineClip[],
  metadata: ReadonlyMap<string, SourceMetadata>,
  times: readonly number[],
) {
  // 長尺でも全体に点を配り、探す窓を増やしすぎない。
  const windowSeconds = Math.max(2, (times.at(-1) ?? 0) / 48)
  const windows = new Map<number, OverviewCandidate>()
  for (let index = 0; index < times.length - 1; index++) {
    const sampleTime = times[index] + (times[index + 1] - times[index]) / 2
    const clipA = findActiveClip(clipsA, sampleTime)
    const clipB = findActiveClip(clipsB, sampleTime)
    if (!clipA || !clipB) continue
    const metaA = metadata.get(clipA.mediaId)
    const metaB = metadata.get(clipB.mediaId)
    if (!metaA?.overviewDecodeCosts || !metaB?.overviewDecodeCosts) continue
    const a = getFrameRequest(clipA, metaA.frames, sampleTime)
    const b = getFrameRequest(clipB, metaB.frames, sampleTime)
    if (!a || !b) continue

    const costA = metaA.overviewDecodeCosts.get(a.timing.timestamp)
    const costB = metaB.overviewDecodeCosts.get(b.timing.timestamp)
    if (costA === undefined || costB === undefined || (costA > 0 && costB > 0)) continue
    const cost = costA + costB
    const window = Math.floor(sampleTime / windowSeconds)
    const selected = windows.get(window)
    if (!selected || selected.cost > cost) windows.set(window, { index, clipA, clipB, a, b, cost })
  }
  // 同じコストなら前半だけに時間を使わないよう、離れた窓から読む。
  const chronological = [...windows.values()]
  const spread: OverviewCandidate[] = []
  const ranges = [[0, chronological.length]]
  for (const [start, end] of ranges) {
    if (start >= end) continue
    const mid = (start + end) >>> 1
    spread.push(chronological[mid])
    ranges.push([start, mid], [mid + 1, end])
  }
  return spread.sort((a, b) => a.cost - b.cost)
}
