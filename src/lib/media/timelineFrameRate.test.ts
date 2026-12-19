import { expect, it } from 'vitest'

import { getTimelineFrameRate } from './timelineFrameRate'
import { formatTimelineRulerFrame, timelineRulerMarkers } from './timelineRuler'

it('uses the fastest placed A/B video and falls back when no clip has a measured rate', () => {
  const files = [
    { id: 'slow', type: 'video', frameRate: 10 },
    { id: 'fast', type: 'video', frameRate: 24 },
    { id: 'unplaced', type: 'video', frameRate: 60 },
    { id: 'image', type: 'image' },
  ] as const
  expect(
    getTimelineFrameRate(
      [
        { type: 'a', clips: [{ mediaId: 'fast' }] },
        { type: 'b', clips: [{ mediaId: 'slow' }] },
        { type: 'media', clips: [{ mediaId: 'unplaced' }] },
      ],
      files,
    ),
  ).toBe(24)
  expect(getTimelineFrameRate([{ type: 'a', clips: [{ mediaId: 'slow' }] }], files)).toBe(10)
  expect(getTimelineFrameRate([{ type: 'b', clips: [{ mediaId: 'image' }] }], files)).toBe(30)
})

it.each([24, 30, 29.97])('uses frame-aligned ruler labels at %s fps', (frameRate) => {
  const markers = timelineRulerMarkers(4, 600, 0, 2400, frameRate).filter((marker) => marker.major)
  const labels = markers.map(({ frame, time }) => ({
    label: formatTimelineRulerFrame(frame, frameRate),
    time,
  }))
  const first = labels.find(({ time }) => Math.abs(time - 1) < 0.01)
  const third = labels.find(({ time }) => Math.abs(time - 3) < 0.01)
  expect(first?.label).toBe('1:00')
  expect(third?.label).toBe('3:00')
})
