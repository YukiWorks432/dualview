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

export function timelineDiffOverviewBudgetMs(duration: number) {
  return duration >= 60 ? 1000 : Math.max(120, duration * 10)
}

export function selectTimelineDiffOverview(
  clipsA: readonly TimelineClip[],
  clipsB: readonly TimelineClip[],
  metadata: ReadonlyMap<string, SourceMetadata>,
  times: readonly number[],
  background?: 'avc' | 'prores',
) {
  // 長尺でも全体に点を配り、探す窓を増やしすぎない。
  const windowSeconds = Math.max(1, (times.at(-1) ?? 0) / 300)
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
    if (costA === undefined || costB === undefined) continue
    const cost = costA + costB
    const window = Math.floor(sampleTime / windowSeconds)
    const selected = windows.get(window)
    if (!selected || selected.cost > cost) windows.set(window, { index, clipA, clipB, a, b, cost })
  }
  // 同じコストなら前半だけに時間を使わないよう、離れた窓から読む。
  const spread: OverviewCandidate[] = []
  const groups = new Map<number, OverviewCandidate[]>()
  for (const point of windows.values()) {
    const group = groups.get(point.cost)
    if (group) group.push(point)
    else groups.set(point.cost, [point])
  }
  for (const [, chronological] of [...groups].sort(([a], [b]) => a - b)) {
    const ranges = [[0, chronological.length]]
    for (const [start, end] of ranges) {
      if (start >= end) continue
      const mid = (start + end) >>> 1
      spread.push(chronological[mid])
      ranges.push([start, mid], [mid + 1, end])
    }
  }
  if (background === 'prores') {
    // 長さの違いは順序だけに使う。同じ長さのフレームも画素で確認する。
    const changed: OverviewCandidate[] = []
    const same: OverviewCandidate[] = []
    for (const point of spread) {
      const sizeA = metadata
        .get(point.clipA.mediaId)
        ?.proResPacketSizes?.get(point.a.timing.timestamp)
      const sizeB = metadata
        .get(point.clipB.mediaId)
        ?.proResPacketSizes?.get(point.b.timing.timestamp)
      if (sizeA !== sizeB) changed.push(point)
      else same.push(point)
    }
    // 片方だけを並べると序盤の「位置ずれ」の案内が偏るため、交互に読む。
    const ordered: OverviewCandidate[] = []
    for (let i = 0; i < Math.max(changed.length, same.length); i++) {
      if (changed[i]) ordered.push(changed[i])
      if (same[i]) ordered.push(same[i])
    }
    return ordered
  }
  if (background === 'avc') {
    const keys = spread.filter(({ cost }) => cost === 0)
    // 各走査の末尾に近い GOP から着手し、同じキーからの復号は時刻順にまとめる。
    const runs: OverviewCandidate[][] = [[]]
    for (const point of windows.values()) {
      if (point.cost === 0) runs.push([])
      else runs.at(-1)!.push(point)
    }
    const half = Math.ceil((times.length - 1) / 2)
    const inter = runs.filter((run) => run.length)
    inter.sort((a, b) => (b[0].index % half) - (a[0].index % half))
    return keys.concat(inter.flat())
  }
  // 従来の最大48点を確保できる場合、残り時間でキー間の点も試す。
  const between = spread.findIndex((point) => point.cost > 0)
  if (between > 48) spread.splice(48, 0, ...spread.splice(between, 1))
  return spread
}
