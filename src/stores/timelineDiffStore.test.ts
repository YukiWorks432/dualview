import { afterEach, describe, expect, it, vi } from 'vitest'

import type { TimelineDiffThumbnail } from '../lib/media/timelineDiffThumbnails'
import { useTimelineDiffStore } from './timelineDiffStore'

describe('timeline difference session results', () => {
  it('keeps inspected frames on cancellation and clears results when analysis inputs change', () => {
    const store = useTimelineDiffStore.getState()
    store.beginAnalysis('cancelled-job', 'input-fingerprint')
    store.receiveFrames(
      'cancelled-job',
      {
        startIndex: 0,
        frames: [
          {
            startTime: 0,
            endTime: 0.5,
            sampleTime: 0.25,
            differenceRate: 0.2,
            status: 'compared',
            clipAId: 'a',
            clipBId: 'b',
          },
        ],
      },
      4,
    )
    store.requestCancellation('cancelled-job')
    store.finishAnalysis('cancelled-job', 'partial', 'Stopped by user')

    expect(useTimelineDiffStore.getState().status).toBe('partial')
    expect(useTimelineDiffStore.getState().frames).toHaveLength(1)
    expect(useTimelineDiffStore.getState().segments).toHaveLength(1)

    useTimelineDiffStore.getState().setResolution('detailed')

    expect(useTimelineDiffStore.getState().status).toBe('stale')
    expect(useTimelineDiffStore.getState().frames).toHaveLength(0)
    expect(useTimelineDiffStore.getState().segments).toHaveLength(0)
  })
})

describe('resuming a cancelled comparison', () => {
  it('retains the prefix across a second cancellation and joins a highlight across the restart', () => {
    const store = useTimelineDiffStore.getState()
    store.setAreaThreshold(0.02)
    store.beginAnalysis('first', 'unchanged-input')
    const first = {
      startTime: 0,
      endTime: 1,
      sampleTime: 0.5,
      status: 'compared' as const,
      differenceRate: 0.2,
      clipAId: 'a',
      clipBId: 'b',
    }
    store.receiveFrames('first', { startIndex: 0, frames: [first] }, 2)
    store.finishAnalysis('first', 'partial', undefined, true)
    expect(useTimelineDiffStore.getState().canResume).toBe(true)
    store.resumeAnalysis('second')
    store.finishAnalysis('second', 'partial', undefined, true)
    store.setAreaThreshold(0.15)
    expect(useTimelineDiffStore.getState()).toMatchObject({
      canResume: true,
      progress: 50,
      completedFrames: 1,
    })
    store.resumeAnalysis('third')
    store.receiveFrames('first', { startIndex: 1, frames: [first] }, 2)
    store.receiveFrames(
      'third',
      {
        startIndex: 1,
        frames: [{ ...first, startTime: 1, endTime: 2, sampleTime: 1.5, differenceRate: 0.4 }],
      },
      2,
    )
    store.finishAnalysis('third', 'complete')
    const state = useTimelineDiffStore.getState()
    expect(state.frames).toHaveLength(2)
    expect(state.segments).toEqual([
      { startTime: 0, endTime: 2, maxDifferenceTime: 1.5, maxDifferenceRate: 0.4 },
    ])
    expect(state.canResume).toBe(false)
  })

  it('does not offer to reuse a failed interval or an empty prefix', () => {
    const store = useTimelineDiffStore.getState()
    store.beginAnalysis('empty', 'input')
    store.finishAnalysis('empty', 'partial', undefined, true)
    expect(useTimelineDiffStore.getState().canResume).toBe(false)
    store.beginAnalysis('failure', 'input')
    store.receiveFrames(
      'failure',
      {
        startIndex: 0,
        frames: [
          { startTime: 0, endTime: 1, sampleTime: 0.5, status: 'error', differenceRate: null },
        ],
      },
      2,
    )
    store.finishAnalysis('failure', 'partial', undefined, true)
    expect(useTimelineDiffStore.getState().canResume).toBe(false)
  })
})

it('does not show 100 percent until the worker confirms completion', () => {
  useTimelineDiffStore.getState().beginAnalysis('long-comparison', 'pair')
  useTimelineDiffStore.getState().receiveFrames(
    'long-comparison',
    {
      startIndex: 0,
      frames: [
        { startTime: 0, endTime: 1, sampleTime: 0.5, status: 'compared', differenceRate: 0 },
      ],
    },
    1,
  )
  expect(useTimelineDiffStore.getState().progress).toBe(99)
  useTimelineDiffStore.getState().finishAnalysis('long-comparison', 'complete')
  expect(useTimelineDiffStore.getState().progress).toBe(100)
})

it('scores live and restored results at the current pixel threshold', () => {
  const store = useTimelineDiffStore.getState()
  store.setColorThreshold(0.1)
  store.setAreaThreshold(0.2)
  store.beginAnalysis('live', 'live-input')
  const counts = new Uint32Array(102)
  counts[20] = 1
  counts[31] = 1
  const first = {
    startTime: 0,
    endTime: 1,
    sampleTime: 0.5,
    status: 'compared' as const,
    differenceRate: 0.5,
    histogram: { counts, pixelCount: 4 },
    clipAId: 'a',
    clipBId: 'b',
  }
  const second = { ...first, startTime: 1, endTime: 2, sampleTime: 1.5 }
  store.receiveFrames('live', { startIndex: 0, frames: [first] }, 2)
  store.receiveFrames('live', { startIndex: 1, frames: [second] }, 2, 1)
  store.setColorThreshold(0.306)
  expect(useTimelineDiffStore.getState()).toMatchObject({
    jobId: 'live',
    status: 'analyzing',
    colorThreshold: 0.31,
    frames: [{ differenceRate: 0 }, { differenceRate: 0 }],
    segments: [],
  })
  store.finishAnalysis('live', 'complete')
  expect(useTimelineDiffStore.getState().frames.map((frame) => frame.differenceRate)).toEqual([
    0, 0,
  ])
  store.invalidate()
  store.setColorThreshold(0.304)
  expect(store.restoreResult('live-input')).toBe(true)
  expect(useTimelineDiffStore.getState()).toMatchObject({
    status: 'complete',
    colorThreshold: 0.3,
    frames: [{ differenceRate: 0.25 }, { differenceRate: 0.25 }],
    segments: [{ startTime: 0, endTime: 2, maxDifferenceRate: 0.25 }],
  })
  store.setColorThreshold(0.1)
})

it('retains the five most recently used results and applies the current area threshold on restore', () => {
  const store = useTimelineDiffStore.getState()
  const frame = {
    startTime: 0,
    endTime: 1,
    sampleTime: 0.5,
    status: 'compared' as const,
    differenceRate: 0.5,
    clipAId: 'a',
    clipBId: 'b',
  }
  const finish = (index: number) => {
    const id = `cache-${index}`
    store.beginAnalysis(id, id)
    store.receiveFrames(id, { startIndex: 0, frames: [frame] }, 1)
    store.finishAnalysis(id, 'complete')
    store.invalidate()
  }

  for (let index = 1; index <= 5; index++) finish(index)
  store.beginAnalysis('unfinished', 'unfinished')
  store.invalidate()
  expect(store.restoreResult('cache-1')).toBe(true)
  store.invalidate()
  finish(6)
  expect(store.restoreResult('cache-2')).toBe(false)
  store.setAreaThreshold(0.6)
  for (const index of [1, 3, 4, 5, 6]) {
    expect(store.restoreResult(`cache-${index}`)).toBe(true)
    expect(useTimelineDiffStore.getState()).toMatchObject({
      status: 'complete',
      frames: [frame],
      segments: [],
    })
    store.invalidate()
  }
})

it('keeps out-of-order results, ignores overlaps and joins highlights only across finished intervals', () => {
  const store = useTimelineDiffStore.getState()
  store.setAreaThreshold(0.02)
  store.beginAnalysis('indexed', 'indexed-input')
  const score = (startTime: number, differenceRate: number) => ({
    startTime,
    endTime: startTime + 1,
    sampleTime: startTime + 0.5,
    status: 'compared' as const,
    differenceRate,
  })
  store.receiveFrames('indexed', { startIndex: 3, frames: [score(3, 0.4), score(4, 0.3)] }, 6, 1)
  store.receiveFrames('indexed', { startIndex: 0, frames: [score(0, 0.2)] }, 6)
  store.receiveFrames('indexed', { startIndex: 3, frames: [score(3, 0.9)] }, 6, 1)
  expect(useTimelineDiffStore.getState()).toMatchObject({
    completedFrames: 3,
    progress: 50,
    comparedRanges: [
      { startIndex: 0, endIndex: 1 },
      { startIndex: 3, endIndex: 5 },
    ],
    segments: [
      { startTime: 0, endTime: 1, maxDifferenceRate: 0.2 },
      { startTime: 3, endTime: 5, maxDifferenceRate: 0.4 },
    ],
  })

  store.requestCancellation('indexed')
  store.finishAnalysis('indexed', 'partial', undefined, true)
  store.invalidate()
  expect(store.restoreResult('indexed-input')).toBe(true)
  expect(useTimelineDiffStore.getState()).toMatchObject({
    canResume: true,
    completedFrames: 3,
    comparedRanges: [
      { startIndex: 0, endIndex: 1 },
      { startIndex: 3, endIndex: 5 },
    ],
  })
  store.resumeAnalysis('continued')
  store.receiveFrames(
    'continued',
    { startIndex: 1, frames: [score(1, 0.2), score(2, 0.5), score(3, 1)] },
    6,
  )
  store.receiveFrames('continued', { startIndex: 5, frames: [score(5, 0)] }, 6)
  store.finishAnalysis('continued', 'complete')
  expect(useTimelineDiffStore.getState()).toMatchObject({
    progress: 100,
    comparedRanges: [{ startIndex: 0, endIndex: 6 }],
    segments: [{ startTime: 0, endTime: 5, maxDifferenceRate: 0.5, maxDifferenceTime: 2.5 }],
  })
})

it('keeps the actual peak thumbnail as parallel ranges join and releases masks at a new threshold', () => {
  const store = useTimelineDiffStore.getState()
  store.setAreaThreshold(0.02)
  store.setColorThreshold(0.1)
  store.beginAnalysis('peaks', 'peak-input')
  const frame = (startTime: number, low: number, high: number) => {
    const counts = new Uint32Array(102)
    counts[20] = low
    counts[50] = high
    return {
      startTime,
      endTime: startTime + 1,
      sampleTime: startTime + 0.5,
      status: 'compared' as const,
      differenceRate: (low + high) / 10,
      histogram: { counts, pixelCount: 10 },
    }
  }
  const image = (sampleTime: number): TimelineDiffThumbnail => ({
    sampleTime,
    images: [new Blob(), new Blob(), new Blob()],
  })
  const early = image(0.5)
  const late = image(1.5)
  const cache = () => useTimelineDiffStore.getState().thumbnails

  // The tail reports first. After the prefix arrives, its eight changed pixels
  // exceed the tail's five. At threshold 0.3, only the tail's five still count.
  store.receiveFrames(
    'peaks',
    {
      startIndex: 1,
      frames: [frame(1, 0, 5)],
      thumbnails: { colorThreshold: 0.1, entries: [late] },
    },
    3,
    1,
  )
  expect(cache().get(1.5)).toBe(late)
  store.receiveFrames(
    'peaks',
    {
      startIndex: 0,
      frames: [frame(0, 8, 0)],
      thumbnails: { colorThreshold: 0.1, entries: [early] },
    },
    3,
  )
  expect([...cache().values()]).toEqual([early])

  store.setColorThreshold(0.3)
  // 変更前の設定で作った画像が遅れて届いても、差分率だけは現在の設定で使える。
  store.receiveOverview('peaks', 2, frame(2, 4, 3), {
    colorThreshold: 0.1,
    entries: [image(2.5)],
  })
  expect(useTimelineDiffStore.getState().overview[2].differenceRate).toBeCloseTo(0.3)
  expect(useTimelineDiffStore.getState().segments[0].maxDifferenceTime).toBe(1.5)
  expect(cache().size).toBe(0)
  store.receiveThumbnail('peak-input', 0.1, late)
  expect(cache().size).toBe(0)
  const regenerated = image(1.5)
  store.receiveThumbnail('peak-input', 0.3, regenerated)
  expect(cache().get(1.5)).toBe(regenerated)

  store.setColorThreshold(0.1)
  expect(useTimelineDiffStore.getState().segments[0].maxDifferenceTime).toBe(0.5)
  expect(cache().size).toBe(0)
  store.receiveThumbnail('peak-input', 0.1, early)
  expect(cache().get(0.5)).toBe(early)
  store.invalidate()
  store.receiveThumbnail('peak-input', 0.1, early)
  expect(cache().size).toBe(0)
})

it('shares the image limit with overview samples and keeps only inspected peaks on cancellation', () => {
  const store = useTimelineDiffStore.getState()
  store.setAreaThreshold(0.02)
  store.setColorThreshold(0.1)
  store.beginAnalysis('samples', 'preview-input')
  const frame = (index: number) => ({
    startTime: index,
    endTime: index + 1,
    sampleTime: index + 0.5,
    status: 'compared' as const,
    differenceRate: index === 300 ? 0.2 : 0.4,
  })
  const thumbnail = (index: number): TimelineDiffThumbnail => ({
    sampleTime: index + 0.5,
    images: [new Blob(), new Blob(), new Blob()],
  })
  const peak = thumbnail(0)
  store.receiveFrames(
    'samples',
    { startIndex: 0, frames: [frame(0)], thumbnails: { colorThreshold: 0.1, entries: [peak] } },
    301,
  )
  store.setDisplayedThumbnailTimes([peak.sampleTime])
  for (let i = 1; i <= 300; i++) {
    store.receiveOverview('samples', i, frame(i), { colorThreshold: 0.1, entries: [thumbnail(i)] })
  }
  const { thumbnails, completedFrames } = useTimelineDiffStore.getState()
  expect(completedFrames).toBe(1)
  expect(thumbnails.size).toBe(300)
  expect(thumbnails.get(0.5)).toBe(peak)
  expect(thumbnails.get(300.5)?.sampleTime).toBe(300.5)

  // 本解析では二つの点が同一区間に入る。最大の点だけが確定一覧に残る。
  store.receiveFrames('samples', { startIndex: 299, frames: [frame(299), frame(300)] }, 301)
  const confirmed = useTimelineDiffStore.getState()
  expect(confirmed.segments.at(-1)?.maxDifferenceTime).toBe(299.5)
  expect(confirmed.thumbnails.has(300.5)).toBe(false)

  store.requestCancellation('samples')
  store.finishAnalysis('samples', 'partial', undefined, true)
  const result = useTimelineDiffStore.getState()
  expect(result.canResume).toBe(true)
  expect([...result.thumbnails.keys()]).toEqual([0.5, 299.5])
  store.setDisplayedThumbnailTimes([])
  store.invalidate()
})

describe('reviewing confirmed intervals', () => {
  function setup() {
    const store = useTimelineDiffStore.getState()
    store.setColorThreshold(0.1)
    store.setAreaThreshold(0.02)
    store.beginAnalysis('review', 'source')
    return store
  }

  function frame(second: number) {
    return {
      startTime: second,
      endTime: second + 1,
      sampleTime: second + 0.5,
      status: 'compared' as const,
      differenceRate: 0.2,
    }
  }

  it('retains independent decisions on resume and reopens a merged interval even when the peak is unchanged', () => {
    const store = setup()
    const read = useTimelineDiffStore.getState
    for (const startIndex of [1, 3, 5])
      store.receiveFrames('review', { startIndex, frames: [frame(startIndex)] }, 8)
    const [first, second, third] = read().segments
    store.markInterval(first, 'reviewed')
    store.markInterval(second, 'held')
    store.markInterval(third, 'reviewed')
    store.requestCancellation('review')
    store.finishAnalysis('review', 'partial', undefined, true)
    store.resumeAnalysis('more')
    expect(read().reviewMarks.get(3)).toBe('held')
    store.receiveFrames('more', { startIndex: 2, frames: [frame(2)] }, 8)
    expect(read().segments[0]).toMatchObject({ startTime: 1, endTime: 4, maxDifferenceTime: 1.5 })
    expect([...read().reviewMarks]).toEqual([[5, 'reviewed']])
    store.markInterval(first, 'reviewed')
    expect(read().reviewMarks.has(1)).toBe(false)
  })

  afterEach(() => vi.unstubAllGlobals())

  it('restores only matching results even if a new decision precedes the later scan batches', () => {
    const data = new Map<string, string>()
    vi.stubGlobal('localStorage', { getItem: data.get.bind(data), setItem: data.set.bind(data) })
    const store = setup()
    const read = useTimelineDiffStore.getState
    const source = { projectId: 'mv', signature: 'cut-1' }
    const scan = (input = source) => {
      store.beginAnalysis('second', 'file', input)
      for (const startIndex of [1, 3, 5])
        store.receiveFrames('second', { startIndex, frames: [frame(startIndex)] }, 6)
    }
    scan()
    store.markInterval(read().segments[0], 'reviewed')
    store.markInterval(read().segments[2], 'held')
    store.markInterval(read().segments[2], 'held', '字幕')
    scan({ ...source, projectId: 'other' })
    expect(read().reviewMarks.size).toBe(0)
    scan({ ...source, signature: 'cut-2' })
    expect(read().reviewMarks.size).toBe(0)
    store.beginAnalysis('partial', 'reloaded', source)
    store.receiveFrames('partial', { startIndex: 3, frames: [frame(3)] }, 6)
    expect(read().reviewMarks.size).toBe(0)
    store.markInterval(read().segments[0], 'reviewed')
    scan()
    expect([...read().reviewMarks]).toEqual([
      [1, 'reviewed'],
      [3, 'reviewed'],
      [5, 'held'],
    ])
    expect(read().reviewBook.entries.get(5)?.comment).toBe('字幕')
    store.setAreaThreshold(0.05)
    expect(read().reviewMarks.size).toBe(0)
    store.setAreaThreshold(0.02)
    expect(read().reviewMarks.size).toBe(3)
    store.beginAnalysis('changed', 'reloaded', source)
    store.receiveFrames(
      'changed',
      { startIndex: 5, frames: [{ ...frame(5), differenceRate: 0.7 }] },
      6,
    )
    expect(read().reviewMarks.size).toBe(0)
  })

  it('keeps the decision available when browser storage fails', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => {
        throw new Error('full')
      },
    })
    const store = setup()
    store.beginAnalysis('scan', 'video', { projectId: 'mv', signature: 'cut' })
    store.receiveFrames('scan', { startIndex: 0, frames: [frame(0)] }, 1)
    store.markInterval(useTimelineDiffStore.getState().segments[0], 'held')
    expect(useTimelineDiffStore.getState().reviewMarks.get(0)).toBe('held')
    expect(useTimelineDiffStore.getState().reviewBook.failed).toBe(true)
  })

  it('resets decisions on changed thresholds and new comparisons even for the same time range', () => {
    const store = setup()
    const read = useTimelineDiffStore.getState
    store.receiveFrames('review', { startIndex: 0, frames: [frame(0)] }, 1)
    store.markInterval(read().segments[0], 'held')
    store.setAreaThreshold(0.03)
    expect(read().reviewMarks.size).toBe(0)
    store.markInterval(read().segments[0], 'reviewed')
    store.setColorThreshold(0.12)
    expect(read().reviewMarks.size).toBe(0)
    store.markInterval(read().segments[0], 'reviewed')
    store.beginAnalysis('next', 'another')
    store.receiveFrames('next', { startIndex: 0, frames: [frame(0)] }, 1)
    expect(read().reviewMarks.size).toBe(0)
  })
})
