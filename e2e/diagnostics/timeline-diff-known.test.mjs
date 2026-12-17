import { expect, it } from 'vitest'

import { validateKnownComparison } from './timeline-diff-known.mjs'

it('requires the expected change at its original time and every unaffected interval', () => {
  const frames = Array.from({ length: 9000 }, (_, index) => ({
    startTime: index / 30,
    endTime: (index + 1) / 30,
    sampleTime: (index + 0.5) / 30,
    status: 'compared',
    clipAId: 'a',
    clipBId: 'b',
    differenceRate: 0,
  }))
  for (let second = 2; second < 300; second += 5) frames[second * 30].differenceRate = 0.125
  expect(validateKnownComparison(frames)).toEqual([])
  expect(validateKnownComparison(frames.slice(1))).not.toEqual([])
  const [before, change] = [frames[59], frames[60]]
  before.differenceRate = change.differenceRate
  change.differenceRate = 0
  expect(validateKnownComparison(frames)).toHaveLength(2)
  before.differenceRate = 0
  change.differenceRate = 0.25
  expect(validateKnownComparison(frames)).toHaveLength(1)
})
