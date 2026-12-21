import { expect, test } from 'vitest'

import { retainTimelineDiffThumbnails, type TimelineDiffThumbnail } from './timelineDiffThumbnails'

test('keeps displayed peaks while evicting unused images past the 300-interval budget', () => {
  const candidates: TimelineDiffThumbnail[] = Array.from({ length: 302 }, (_, sampleTime) => ({
    sampleTime,
    images: [new Blob(['A']), new Blob(['B']), new Blob(['mask'])],
  }))
  const peaks = new Set(candidates.map(({ sampleTime }) => sampleTime))
  const current = new Map(candidates.slice(0, 300).map((item) => [item.sampleTime, item]))
  const result = retainTimelineDiffThumbnails(current, candidates.slice(300), peaks, new Set([0]))
  expect(result.size).toBe(300)
  expect(result.get(0)).toBe(candidates[0])
  expect(result.get(301)).toBe(candidates[301])
  expect(result.has(1)).toBe(false)
  expect(result.has(2)).toBe(false)

  peaks.delete(0)
  const adjusted = retainTimelineDiffThumbnails(result, [], peaks, new Set([0]))
  expect(adjusted.has(0)).toBe(false)
  expect(adjusted.size).toBe(299)
})
