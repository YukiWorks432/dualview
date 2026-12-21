import { afterEach, expect, test, vi } from 'vitest'

import { sampleTimelineDiffThumbnail } from './timelineDiffThumbnailPixels'

afterEach(() => vi.unstubAllGlobals())

test('preserves one-row differences that fall between the centers of thumbnail pixels', () => {
  vi.stubGlobal(
    'ImageData',
    class {
      width: number
      height: number
      data: Uint8ClampedArray

      constructor(width: number, height: number) {
        this.width = width
        this.height = height
        this.data = new Uint8ClampedArray(width * height * 4)
      }
    },
  )
  const width = 640
  const height = 360
  const a = new Uint8ClampedArray(width * height * 4)
  const b = a.slice()
  for (let row = 0; row < height; row++) {
    for (let x = 0; x < width; x++) {
      const offset = (row * width + x) * 4
      a[offset + 3] = b[offset + 3] = 255
      if (row % 2 === 1 && x < width / 2) b.fill(255, offset, offset + 3)
    }
  }
  const [left, right, mask] = sampleTimelineDiffThumbnail(a, b, { width, height }, 0.1, true)
  expect([mask.width, mask.height]).toEqual([160, 90])
  expect([...left.data.slice(0, 4)]).toEqual([0, 0, 0, 255])
  expect([...right.data.slice(0, 4)]).toEqual([128, 128, 128, 255])
  expect([...mask.data.slice(0, 4)]).toEqual([255, 255, 255, 255])
  expect([...mask.data.slice(80 * 4, 81 * 4)]).toEqual([0, 0, 0, 255])
  expect(mask.data.filter((value, i) => i % 4 === 0 && value === 255)).toHaveLength(80 * 90)
})
