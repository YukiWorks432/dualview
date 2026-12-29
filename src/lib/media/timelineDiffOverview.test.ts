import { describe, expect, it } from 'vitest'

import { collectTimelineDiffEventTimes } from './timelineDiff'
import { selectTimelineDiffOverview, timelineDiffOverviewBudgetMs } from './timelineDiffOverview'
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
