import { describe, expect, it } from 'vitest'

import { collectTimelineDiffEventTimes } from './timelineDiff'
import {
  createAvcOverviewControl,
  selectTimelineDiffOverview,
  timelineDiffOverviewBudgetMs,
} from './timelineDiffOverview'
import type { SourceMetadata } from './timelineDiffParallel'

function clip(mediaId: string, startTime = 0, endTime = 6) {
  return {
    id: mediaId,
    trackId: mediaId,
    mediaId,
    startTime,
    endTime,
    inPoint: 0,
    outPoint: endTime - startTime,
  }
}

function video(costs: number[]): SourceMetadata {
  return {
    frames: costs.map((_, index) => ({ timestamp: index / 2, duration: 0.5 })),
    overviewDecodeCosts: new Map(costs.map((cost, index) => [index / 2, cost])),
    displayWidth: 640,
    displayHeight: 360,
    orderedRead: true,
  }
}

function selectedTimes(a: SourceMetadata, b: SourceMetadata, clipB = clip('b'), count = Infinity) {
  const clipsA = [clip('a')]
  const clipsB = [clipB]
  const metadata = new Map([
    ['a', a],
    ['b', b],
  ])
  const times = collectTimelineDiffEventTimes(
    6,
    clipsA,
    clipsB,
    new Map([
      ['a', a.frames],
      ['b', b.frames],
    ]),
  )
  return selectTimelineDiffOverview(clipsA, clipsB, metadata, times)
    .slice(0, count)
    .map(({ index }) => times[index])
    .sort((a, b) => a - b)
}

const a = video([0, 1, 2, 3, 0, 1, 2, 3, 0, 1, 2, 3])

describe('4K H.264 overview load', () => {
  it('keeps the head start and allows automatic decoding between keys once the scan is fast', () => {
    const control = createAvcOverviewControl(18000, 1000)
    expect(control.mode(800, 0, 0)).toBe('auto')
    expect(control.mode(1500, 200, 60)).toBe('software')
    expect(control.mode(3000, 460, 0)).toBe('software')
    expect(control.mode(3200, 470, 60)).toBe('auto')
    expect(control.mode(3400, 490, 0)).toBe('auto')
  })

  it('responds to a sustained slowdown without switching back and forth at intermediate speeds', () => {
    const control = createAvcOverviewControl(18000, 0)
    expect(control.mode(2000, 440, 60)).toBe('auto')
    // Both intervals at 108 fps keep the previous setting.
    expect(control.mode(4000, 656, 60)).toBe('auto')
    expect(control.mode(6000, 806, 60)).toBe('software')
    expect(control.mode(8000, 1022, 60)).toBe('software')
    expect(control.mode(10000, 1500, 60)).toBe('auto')
  })

  it('yields to a nearly finished scan but keeps looking if the same frames will take longer', () => {
    const fast = createAvcOverviewControl(18000, 0)
    const slow = createAvcOverviewControl(18000, 0)
    expect(fast.mode(60000, 15000, 0)).toBe('software')
    expect(fast.mode(60100, 15000, 60)).toBe('stop')
    expect(slow.mode(200000, 15000, 60)).toBe('software')
  })

  it('measures fresh progress after playback instead of counting the pause or reusing the old rate', () => {
    const control = createAvcOverviewControl(18000, 0)
    expect(control.mode(4000, 1000, 60)).toBe('auto')
    control.resume(64000, 1000)
    expect(control.mode(64200, 1020, 60)).toBe('software')
    expect(control.mode(66000, 1420, 60)).toBe('auto')
  })
})

describe('timeline difference overview', () => {
  it('preserves short clip budgets and allows a full second starting at one minute', () => {
    expect(timelineDiffOverviewBudgetMs(5)).toBe(120)
    expect(timelineDiffOverviewBudgetMs(59)).toBe(590)
    expect(timelineDiffOverviewBudgetMs(60)).toBe(1000)
    expect(timelineDiffOverviewBudgetMs(300)).toBe(1000)
  })

  it('chooses the shared keys even when the other side has extra keys', () => {
    expect(selectedTimes(a, video([0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1]), clip('b'), 3)).toEqual([
      0, 2, 4,
    ])
  })

  it('chooses the point with the fewest preceding packets across both reads', () => {
    // At 2s B needs three extra packets, at 2.5s A needs one.
    expect(selectedTimes(a, video([0, 0, 1, 2, 3, 0, 1, 2, 3, 0, 1, 2]), clip('b'), 3)).toEqual([
      0, 2.5, 4.5,
    ])
  })

  it('samples all-intra video evenly and uses the other side’s keys for mixed inputs', () => {
    const intra = video(Array<number>(12).fill(0))
    const shifted = video([0, 1, 2, 3, 4, 0, 1, 2, 3, 0, 1, 2])
    expect(selectedTimes(intra, intra)).toEqual([0, 1, 2, 3, 4, 5])
    expect(selectedTimes(intra, shifted, clip('b'), 3)).toEqual([0, 2.5, 4.5])
  })

  it('offers a sample inside every one-second change between two-second keys', () => {
    const points = selectedTimes(a, a)
    for (let start = 0; start <= 5; start += 0.5) {
      expect(points.some((time) => time >= start && time < start + 1)).toBe(true)
    }
  })

  it('covers the timeline before trying a point between widely spaced keys', () => {
    const source = video(Array.from({ length: 600 }, (_, i) => i % 10))
    const times = Array.from({ length: 601 }, (_, i) => i / 2)
    const points = selectTimelineDiffOverview(
      [clip('a', 0, 300)],
      [clip('b', 0, 300)],
      new Map([
        ['a', source],
        ['b', source],
      ]),
      times,
    )
    const first = points.slice(0, 49).map(({ index }) => times[index])
    expect(first.some((time) => time % 5 !== 0)).toBe(true)
    for (let start = 0; start < 300; start += 10) {
      expect(first.some((time) => time >= start && time < start + 10)).toBe(true)
    }
  })

  it('keeps one point per second and decodes each shared AVC group in order after its key', () => {
    const source = video(Array.from({ length: 600 }, (_, i) => i % 10))
    const times = Array.from({ length: 601 }, (_, i) => i / 2)
    const points = selectTimelineDiffOverview(
      [clip('a', 0, 300)],
      [clip('b', 0, 300)],
      new Map([
        ['a', source],
        ['b', source],
      ]),
      times,
      'avc',
    ).map(({ index }) => times[index])
    const keys = Array.from({ length: 60 }, (_, i) => i * 5)
    expect(points.slice(0, 60).sort((a, b) => a - b)).toEqual(keys)
    for (const key of keys) {
      const at = points.indexOf(key + 1)
      expect(points.slice(at, at + 4)).toEqual([key + 1, key + 2, key + 3, key + 4])
    }
    expect(points).toHaveLength(300)
    expect(points.slice(60, 68)).toEqual(expect.arrayContaining([146, 296]))
  })

  it('keeps one-second changes between staggered AVC keys within reach of the overview', () => {
    // 片側だけキーが0.5秒遅い。毎秒の最も安い点に寄せると点の間が1.5秒空く。
    const left = video(Array.from({ length: 600 }, (_, i) => i % 10))
    const right = video(Array.from({ length: 600 }, (_, i) => (i === 0 ? 0 : (i - 1) % 10)))
    const times = Array.from({ length: 601 }, (_, i) => i / 2)
    const points = selectTimelineDiffOverview(
      [clip('a', 0, 300)],
      [clip('b', 0, 300)],
      new Map([
        ['a', left],
        ['b', right],
      ]),
      times,
      'avc',
      250,
    ).map(({ index }) => times[index])
    expect(points.length).toBeLessThanOrEqual(300)
    for (let start = 0; start <= 299; start += 0.5) {
      expect(points.some((time) => time >= start && time < start + 1)).toBe(true)
    }
    // 左の走査は125秒、右の走査は300秒で終わる。両端近くの変更を先に探す。
    const first = points.slice(0, 12)
    expect(first.some((time) => time >= 120 && time < 125)).toBe(true)
    expect(first.some((time) => time >= 295)).toBe(true)
  })

  it('starts with off-grid shared keys without duplicating frames or exceeding 300 points', () => {
    const source = video(Array.from({ length: 600 }, (_, i) => i % 5))
    const times = Array.from({ length: 601 }, (_, i) => i / 2)
    const samples = selectTimelineDiffOverview(
      [clip('a', 0, 300)],
      [clip('b', 0, 300)],
      new Map([
        ['a', source],
        ['b', source],
      ]),
      times,
      'avc',
      305, // 両方とも 152.5 秒がキー。先頭基準の点も残す。
    ).map(({ index }) => times[index])
    expect(new Set(samples).size).toBe(300)
    expect(samples).toHaveLength(300)
    const keys = Array.from({ length: 120 }, (_, i) => 2.5 * i)
    expect(samples.slice(0, keys.length).sort((a, b) => a - b)).toEqual(keys)
    expect(samples).toContain(297)
  })

  it('uses the staggered split key as the origin for evenly spaced AVC reads', () => {
    const left = video(Array.from({ length: 120 }, (_, i) => i % 10))
    const right = video(Array.from({ length: 120 }, (_, i) => (i === 0 ? 0 : (i - 1) % 10)))
    const times = Array.from({ length: 121 }, (_, i) => i / 2)
    const points = selectTimelineDiffOverview(
      [clip('a', 0, 60)],
      [clip('b', 0, 60)],
      new Map([
        ['a', left],
        ['b', right],
      ]),
      times,
      'avc',
      61,
    ).map(({ index }) => times[index])
    // B のキーは 0.5, 5.5, ...秒。最初の共通キーと各秒の後半を一度ずつ確認する。
    expect(points[0]).toBe(0)
    expect(points.slice(1).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 60 }, (_, i) => i + 0.5),
    )
  })

  it('uses ProRes packet lengths for priority while still sampling equal-length frames', () => {
    const source = video(Array<number>(12).fill(0))
    const timing = source.frames.map(({ timestamp }) => timestamp)
    const a = { ...source, proResPacketSizes: new Map(timing.map((time) => [time, 100])) }
    const b = {
      ...source,
      proResPacketSizes: new Map(timing.map((time) => [time, time === 4 ? 92 : 100])),
    }
    const points = selectTimelineDiffOverview(
      [clip('a')],
      [clip('b')],
      new Map([
        ['a', a],
        ['b', b],
      ]),
      [...timing, 6],
      'prores',
    ).map(({ index }) => timing[index])
    expect(points[0]).toBe(4)
    expect(points.slice(1).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 5])
  })

  it('samples both kinds of ProRes frame early when most changes have different packet sizes', () => {
    const frames = video(Array<number>(24).fill(0))
    const a = {
      ...frames,
      proResPacketSizes: new Map(frames.frames.map(({ timestamp }) => [timestamp, 100])),
    }
    const changed = new Set([0, 3, 6, 7, 9])
    const b = {
      ...frames,
      proResPacketSizes: new Map(
        frames.frames.map(({ timestamp }) => [timestamp, changed.has(timestamp) ? 120 : 100]),
      ),
    }
    const times = Array.from({ length: 25 }, (_, i) => i / 2)
    const points = selectTimelineDiffOverview(
      [clip('a', 0, 12)],
      [clip('b', 0, 12)],
      new Map([
        ['a', a],
        ['b', b],
      ]),
      times,
      'prores',
    ).map(({ index }) => times[index])
    // 最初の6点だけでもサイズが変わった4か所に加え、サイズが同じ2点の画素を確認できる。
    expect(points.slice(0, 6).filter((t) => changed.has(t))).toHaveLength(4)
    expect(points.slice(0, 2).some((t) => !changed.has(t))).toBe(true)
    expect(points.sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, i) => i))
  })

  it('omits windows with gaps or unsupported sources', () => {
    const intra = video(Array<number>(12).fill(0))
    expect(selectedTimes(intra, intra, clip('b', 2, 4))).toEqual([2, 3])
    expect(selectedTimes(intra, { ...intra, overviewDecodeCosts: undefined })).toEqual([])
  })

  it('starts in both halves when equally cheap points span the timeline', () => {
    const intra = video(Array<number>(24).fill(0))
    const times = Array.from({ length: 25 }, (_, index) => index / 2)
    const points = selectTimelineDiffOverview(
      [clip('a', 0, 12)],
      [clip('b', 0, 12)],
      new Map([
        ['a', intra],
        ['b', intra],
      ]),
      times,
    )
    const earlyHalves = new Set(points.slice(0, 2).map(({ index }) => times[index] >= 6))
    expect(earlyHalves).toEqual(new Set([false, true]))
  })
})
