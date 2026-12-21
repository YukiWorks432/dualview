import { expect, test } from 'vitest'

import type { TimelineDiffFrameScore } from './timelineDiff'
import { countScannedTimelineDiffFrames, estimateTimelineDiffSeconds } from './timelineDiffProgress'

test('counts the union of the confirmed prefix and overlapping provisional ranges', () => {
  const frames = (length: number): TimelineDiffFrameScore[] =>
    Array.from({ length }, () => ({
      status: 'compared',
      startTime: 0,
      endTime: 1,
      sampleTime: 0.5,
      differenceRate: 0,
    }))

  // Compared indices are 0–9 and 12–14. Indices 10 and 11 are still unscanned.
  expect(
    countScannedTimelineDiffFrames(5, {
      0: { startIndex: 12, frames: frames(3) },
      1: { startIndex: 3, frames: frames(5) },
      2: { startIndex: 6, frames: frames(4) },
    }),
  ).toBe(13)
})

test('estimates time from a steady rate and hides the estimate during startup or pauses', () => {
  const samples = [
    { time: 1000, frames: 15 },
    { time: 2000, frames: 20 },
    { time: 3000, frames: 25 },
  ]
  expect(estimateTimelineDiffSeconds(samples.slice(0, 2), 100)).toBeNull()
  // 75 intervals remaining at 5 per second.
  expect(estimateTimelineDiffSeconds(samples, 100)).toBe(15)
  expect(
    estimateTimelineDiffSeconds([...samples.slice(1), { time: 4000, frames: 25 }], 100),
  ).toBeNull()
  expect(
    estimateTimelineDiffSeconds([...samples.slice(1), { time: 4000, frames: 22 }], 100),
  ).toBeNull()
})
