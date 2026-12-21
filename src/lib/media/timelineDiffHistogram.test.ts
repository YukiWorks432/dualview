import { expect, it } from 'vitest'

import { calculatePixelDifferenceRate, timelineDiffHistogramRate } from './timelineDiff'
import { calculateTimelineDiffHistogram } from './timelineDiffHistogram'

it.each([true, false])('matches pixelmatch at all 101 thresholds (opaque: %s)', (opaque) => {
  const width = 128
  const height = 128
  // Reproducible, independent channels and a mixture of large and small changes.
  let state = 0x9e3779b9
  const byte = () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return state & 255
  }
  const a = Uint8ClampedArray.from({ length: width * height * 4 }, byte)
  const b = a.slice()
  for (let offset = 0; offset < a.length; offset += 4) {
    const variant = (offset / 4) % 8
    for (let channel = 0; channel < 3; channel++) {
      if (variant !== 0) {
        b[offset + channel] = variant < 4 ? byte() : a[offset + channel] + (byte() % 17) - 8
      }
    }
    if (opaque || variant === 1 || variant === 5) a[offset + 3] = b[offset + 3] = 255
    else if (variant === 2) a[offset + 3] = b[offset + 3] = 0
    else if (variant === 3) b[offset + 3] = 255
    else if (variant > 0 && variant < 7) b[offset + 3] = byte()
  }

  const histogram = calculateTimelineDiffHistogram(a, b, opaque)
  for (let step = 0; step <= 100; step++) {
    const threshold = step / 100
    expect(timelineDiffHistogramRate(histogram, threshold), `threshold ${threshold}`).toBe(
      calculatePixelDifferenceRate(a, b, width, height, threshold, opaque),
    )
  }
})

it('retains pixels exceeding 1.00 and includes exact threshold matches on the matching side', () => {
  const a = Uint8Array.from([0, 0, 255, 255, 130, 130, 130, 0, 1, 2, 3, 0])
  const b = Uint8Array.from([255, 255, 0, 255, 130, 130, 130, 255, 3, 2, 1, 0])
  const histogram = calculateTimelineDiffHistogram(a, b, false)
  for (const threshold of [0, 0.99, 1]) {
    expect(timelineDiffHistogramRate(histogram, threshold)).toBe(
      calculatePixelDifferenceRate(a, b, 3, 1, threshold),
    )
  }
})
