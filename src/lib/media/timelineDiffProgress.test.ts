import { expect, test } from 'vitest'

import { estimateTimelineDiffSeconds } from './timelineDiffProgress'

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
