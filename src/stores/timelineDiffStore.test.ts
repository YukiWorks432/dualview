import { describe, expect, it } from 'vitest'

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
