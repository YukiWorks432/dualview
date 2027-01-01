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

export function createAvcOverviewControl(totalFrames: number, scanStart: number) {
  let measuredAt = scanStart
  let measuredFrames = 0
  let fps = 0
  let fast = false

  return {
    resume(now: number, confirmed: number) {
      measuredAt = Math.max(now, scanStart)
      measuredFrames = confirmed
      fps = 0
      fast = false
    },
    mode(now: number, confirmed: number, cost: number) {
      if (now < scanStart) return 'auto'
      // 確定結果はまとめて届く。1回の通知や短い停止では復号方法を変えない。
      const elapsed = now - measuredAt
      if (elapsed >= 2000) {
        fps = ((confirmed - measuredFrames) * 1000) / elapsed
        measuredAt = now
        measuredFrames = confirmed
      }
      // 等間隔の点に共通キーが交じっても、そこだけのために復号器を作り直さない。
      if (cost > 0) {
        if (totalFrames - confirmed <= fps * 25) return 'stop'
        // 4K60の実測に基づき、速度が境目を行き来する間は現在の設定を保つ。
        fast = fps >= (fast ? 96 : 120)
      }
      return fast ? 'auto' : 'software'
    },
  }
}

export function selectTimelineDiffOverview(
  clipsA: readonly TimelineClip[],
  clipsB: readonly TimelineClip[],
  metadata: ReadonlyMap<string, SourceMetadata>,
  times: readonly number[],
  background?: 'avc' | 'prores',
  splitIndex = 0,
) {
  // 長尺でも全体に点を配り、探す窓を増やしすぎない。
  const windowSeconds = Math.max(1, (times.at(-1) ?? 0) / 300)
  const windows = new Map<number, OverviewCandidate>()
  // 共通キーは別に調べる。分割点が片側だけのキーなら、そこを等間隔の点の一つにする。
  const sharedSplit =
    background === 'avc' &&
    [clipsA[0], clipsB[0]].every(
      (clip) => metadata.get(clip.mediaId)?.overviewDecodeCosts?.get(times[splitIndex]) === 0,
    )
  const origin = sharedSplit ? 0 : splitIndex
  const step =
    background === 'avc'
      ? Math.max(1, Math.ceil((times.length - 1) / 300), Math.round(1 / (times[1] - times[0])))
      : 1
  const grid: OverviewCandidate[] = []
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
    if (background === 'avc') {
      const onGrid = (index - origin) % step === 0
      const sharedKey = cost === 0 && !selected
      if (!onGrid && !sharedKey) continue
      const point = { index, clipA, clipB, a, b, cost }
      if (sharedKey) windows.set(window, point)
      if (onGrid) grid.push(point)
    } else if (!selected || selected.cost > cost) {
      windows.set(window, { index, clipA, clipB, a, b, cost })
    }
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
    // サイズ差のある点を優先しつつ、同じサイズの透過変更も序盤から確認する。
    const ordered: OverviewCandidate[] = []
    for (let i = 0; 2 * i < changed.length || i < same.length; i++) {
      if (changed[2 * i]) ordered.push(changed[2 * i])
      if (same[i]) ordered.push(same[i])
      if (changed[2 * i + 1]) ordered.push(changed[2 * i + 1])
    }
    return ordered
  }
  if (background === 'avc') {
    // 片方のキーだけが挟まる場合も、必要な復号数が減ったら別のまとまりとして扱う。
    const runs: OverviewCandidate[][] = [[]]
    let previous = 0
    const keys = new Set(spread)
    for (const point of grid) {
      if (point.cost === 0 || point.cost < previous) runs.push([])
      if (!keys.has(point)) runs.at(-1)!.push(point)
      previous = point.cost
    }
    // 本解析で後回しになる位置を、分割した各区間の長さに対する割合で比べる。
    const count = times.length - 1
    const split = splitIndex || Math.ceil(count / 2)
    const progress = (point: OverviewCandidate) =>
      point.index < split ? point.index / split : (point.index - split) / (count - split)
    const inter = runs.filter((run) => run.length)
    inter.sort((a, b) => progress(b[0]) - progress(a[0]))
    return spread.concat(inter.flat()).slice(0, 300)
  }
  // 従来の最大48点を確保できる場合、残り時間でキー間の点も試す。
  const between = spread.findIndex((point) => point.cost > 0)
  if (between > 48) spread.splice(48, 0, ...spread.splice(between, 1))
  return spread
}
