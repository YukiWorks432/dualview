import { describe, expect, it } from 'vitest'

import { collectTimelineDiffEventTimes } from './timelineDiff'
import { selectTimelineDiffOverview } from './timelineDiffOverview'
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

function selectedTimes(a: SourceMetadata, b: SourceMetadata, clipB = clip('b')) {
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
    .map(({ index }) => times[index])
    .sort((a, b) => a - b)
}

const a = video([0, 1, 2, 3, 0, 1, 2, 3, 0, 1, 2, 3])

describe('timeline difference overview', () => {
  it('chooses the shared keys even when the other side has extra keys', () => {
    expect(selectedTimes(a, video([0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1]))).toEqual([0, 2, 4])
  })

  it('chooses the point with the fewest preceding packets across both reads', () => {
    // At 2s B needs three extra packets, at 2.5s A needs one.
    expect(selectedTimes(a, video([0, 0, 1, 2, 3, 0, 1, 2, 3, 0, 1, 2]))).toEqual([0, 2.5, 4.5])
  })

  it('samples all-intra video evenly and uses the other side’s keys for mixed inputs', () => {
    const intra = video(Array<number>(12).fill(0))
    const shifted = video([0, 1, 2, 3, 4, 0, 1, 2, 3, 0, 1, 2])
    expect(selectedTimes(intra, intra)).toEqual([0, 2, 4])
    expect(selectedTimes(intra, shifted)).toEqual([0, 2.5, 4.5])
  })

  it('omits windows with gaps or unsupported sources', () => {
    const intra = video(Array<number>(12).fill(0))
    expect(selectedTimes(intra, intra, clip('b', 2, 4))).toEqual([2])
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
