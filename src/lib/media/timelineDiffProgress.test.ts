import { expect, test } from 'vitest'

import { estimateTimelineDiffSeconds, formatTimelineDiffEstimate } from './timelineDiffProgress'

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

test('rounds long waits to minutes while keeping the last seconds readable', () => {
  expect(formatTimelineDiffEstimate(1234)).toBe('21 min')
  expect(formatTimelineDiffEstimate(120)).toBe('2 min')
  expect(formatTimelineDiffEstimate(75)).toBe('75 s')
  expect(formatTimelineDiffEstimate(5)).toBe('5 s')
})
