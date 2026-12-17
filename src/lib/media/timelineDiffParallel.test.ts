import { afterEach, describe, expect, it, vi } from 'vitest'

import { collectTimelineDiffEventTimes, type TimelineDiffFrameScore } from './timelineDiff'
import {
  planTimelineDiff,
  matchesResumePoint,
  startTimelineDiffTail,
  type SourceMetadata,
  type TailRequest,
  type TimelineDiffRequest,
  type TimelineDiffWorkerResponse,
} from './timelineDiffParallel'

function example() {
  const clip = { startTime: 0, endTime: 12, inPoint: 0, outPoint: 12 }
  const input: TimelineDiffRequest = {
    parallel: true,
    clipsA: [{ ...clip, id: 'a', trackId: 'left', mediaId: 'a' }],
    clipsB: [{ ...clip, id: 'b', trackId: 'right', mediaId: 'b' }],
    sources: [],
    duration: 12,
    colorThreshold: 0.1,
    resolution: 'standard',
  }
  function video(keys: number[]): SourceMetadata {
    return {
      frames: Array.from({ length: 12 }, (_, timestamp) => ({ timestamp, duration: 1 })),
      displayWidth: 3840,
      displayHeight: 2160,
      orderedRead: true,
      avcKeyTimes: new Set(keys),
    }
  }
  const a = video([0, 4, 5, 6, 11])
  const b = video([0, 4, 5, 7, 11])
  const metadata = new Map([
    ['a', a],
    ['b', b],
  ])
  const eventTimes = collectTimelineDiffEventTimes(
    12,
    input.clipsA,
    input.clipsB,
    new Map([
      ['a', a.frames],
      ['b', b.frames],
    ]),
  )
  return { input, metadata, eventTimes, a, b }
}

describe('timeline difference partitioning', () => {
  it('selects the common keyframe closest to the middle, preserving the original time grid', () => {
    const { input, metadata, eventTimes } = example()
    expect(planTimelineDiff(input, metadata, eventTimes)?.split).toBe(5)
  })

  it('keeps a single scan if the only common keys are near the ends', () => {
    const { input, metadata, eventTimes, b } = example()
    b.avcKeyTimes = new Set([0, 8, 11])
    expect(planTimelineDiff(input, metadata, eventTimes)?.split).toBeNull()
  })

  it('allows one second of preceding decode only if no common middle key exists', () => {
    const { input, metadata, eventTimes, b } = example()
    b.avcKeyTimes = new Set([0, 7, 11])
    expect(planTimelineDiff(input, metadata, eventTimes)?.split).toBe(7)
    b.avcKeyTimes.add(4)
    expect(planTimelineDiff(input, metadata, eventTimes)?.split).toBe(4)
  })

  it.each([
    [150, 4500],
    [120, 4200],
    [151, 4530],
  ])(
    'plans a five-minute 30 fps comparison with keyframes every 150 and %i frames',
    (period, expected) => {
      const { input, metadata, a, b } = example()
      input.duration = 300
      for (const clip of [...input.clipsA, ...input.clipsB]) {
        clip.outPoint = clip.endTime = 300
      }
      const times = Array.from({ length: 9001 }, (_, index) => index / 30)
      for (const track of [a, b]) {
        track.frames = times.slice(0, -1).map((timestamp) => ({ timestamp, duration: 1 / 30 }))
        track.avcKeyTimes = new Set(times.filter((_, i) => i % (track === a ? 150 : period) === 0))
      }
      expect(planTimelineDiff(input, metadata, times)?.split).toBe(expected)
    },
  )

  it('balances the unchecked suffix and keeps original interval indices', () => {
    const { input, metadata, a, b } = example()
    input.duration = 300
    const times = Array.from({ length: 9001 }, (_, i) => i / 30)
    for (const clip of [...input.clipsA, ...input.clipsB]) {
      clip.outPoint = clip.endTime = 300
    }
    for (const source of [a, b]) {
      source.frames = times.slice(0, -1).map((timestamp) => ({ timestamp, duration: 1 / 30 }))
      source.avcKeyTimes = new Set(times.filter((_, i) => i % 150 === 0))
    }
    expect(planTimelineDiff(input, metadata, times, 3000)).toEqual({ split: 6000 })
    expect(planTimelineDiff(input, metadata, times, 6000)).toEqual({ split: 7500 })
    expect(planTimelineDiff(input, metadata, times, 8701)?.split).toBeLessThan(8701)
    expect(planTimelineDiff({ ...input, diagnosticThreeWay: true }, metadata, times)).toEqual({
      split: 3000,
      secondSplit: 6000,
    })
    b.avcKeyTimes = new Set([0, 150])
    expect(planTimelineDiff({ ...input, diagnosticThreeWay: true }, metadata, times)).toEqual({
      split: 4500,
    })
  })

  it('requires every committed boundary and the original length to resume', () => {
    const intervals = [
      { startTime: 0, endTime: 1 },
      { startTime: 1, endTime: 2 },
    ]
    const resume = { intervals, totalFrames: 3 }
    expect(matchesResumePoint(resume, [0, 1, 2, 3])).toBe(true)
    expect(matchesResumePoint(resume, [0, 0.9, 2, 3])).toBe(false)
    expect(matchesResumePoint(resume, [0, 1, 2, 3, 4])).toBe(false)
    expect(matchesResumePoint({ ...resume, intervals: [] }, [0, 1, 2, 3])).toBe(false)
  })

  it.each([
    [
      'opted out',
      ({ input }) => {
        input.parallel = false
      },
    ],
    [
      'full resolution',
      ({ input }) => {
        input.resolution = 'detailed'
      },
    ],
    [
      'reverse',
      ({ input }) => {
        input.clipsA[0].reverse = true
      },
    ],
    [
      'trimmed',
      ({ input }) => {
        input.clipsB[0].inPoint = 1
      },
    ],
    [
      'different speeds',
      ({ input }) => {
        input.clipsA[0].speed = 2
      },
    ],
    [
      'non-AVC or alpha',
      ({ b }) => {
        b.avcKeyTimes = undefined
      },
    ],
    [
      'random access only',
      ({ a }) => {
        a.orderedRead = false
      },
    ],
    [
      'missing source frame',
      ({ a }) => {
        a.frames.pop()
      },
    ],
    [
      'different timestamps',
      ({ b }) => {
        b.frames[3].timestamp += 0.001
      },
    ],
    [
      'variable frame rate',
      ({ a, b }) => {
        a.frames[9].duration = b.frames[9].duration = 0.5
      },
    ],
  ] as [string, (data: ReturnType<typeof example>) => void][])(
    'keeps %s on a single worker',
    (_, change) => {
      const data = example()
      change(data)
      expect(planTimelineDiff(data.input, data.metadata, data.eventTimes)?.split ?? null).toBeNull()
    },
  )
})

function startTail() {
  const { input, metadata, eventTimes } = example()
  const request: TailRequest = {
    type: 'tail',
    jobId: 'job',
    startIndex: 5,
    input,
    metadata,
    eventTimes,
  }
  const abort = new AbortController()
  let send: (data: TimelineDiffWorkerResponse) => void
  const terminate = vi.fn<() => void>()
  vi.stubGlobal('self', { location: { href: 'https://example.com/worker.js' } })
  vi.stubGlobal(
    'Worker',
    class {
      onmessage!: (event: { data: TimelineDiffWorkerResponse }) => void
      terminate = terminate
      postMessage() {
        send = (data) => this.onmessage({ data })
      }
    },
  )
  const tail = startTimelineDiffTail(request, abort.signal)
  function frame(
    startTime: number,
    status: TimelineDiffFrameScore['status'] = 'compared',
    endTime = startTime + 1,
  ) {
    send({
      type: 'progress',
      jobId: 'job',
      completedFrames: startTime + 1,
      totalFrames: 12,
      frames: [
        {
          startTime,
          endTime,
          sampleTime: startTime + 0.5,
          differenceRate: 0.125,
          status,
        },
      ],
    })
  }
  return { tail, abort, frame, terminate }
}

describe('timeline difference tail delivery', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it.each(['gap', 'error', 'wrong interval'])(
    'returns only the contiguous successes before a %s for serial recovery',
    async (failure) => {
      const { tail, frame, terminate } = startTail()
      frame(5)
      frame(6)
      if (failure === 'gap') frame(8)
      else if (failure === 'wrong interval') frame(7, 'compared', 8.1)
      else frame(7, 'error')
      expect((await tail.take()).map((f) => f.startTime)).toEqual([5, 6])
      expect(await tail.take()).toEqual([])
      expect(terminate).toHaveBeenCalledOnce()
    },
  )

  it('interrupts a waiting reader on cancellation and ignores late results', async () => {
    const { tail, abort, frame, terminate } = startTail()
    const next = tail.take()
    abort.abort()
    frame(5)
    expect(await next).toEqual([])
    expect(terminate).toHaveBeenCalledOnce()
  })

  it('starts a stall timeout only when the first worker needs the tail', async () => {
    vi.useFakeTimers()
    const { tail, frame, terminate } = startTail()
    await vi.advanceTimersByTimeAsync(60000)
    frame(5)
    expect((await tail.take())[0].startTime).toBe(5)
    const next = tail.take()
    await vi.advanceTimersByTimeAsync(5000)
    expect(await next).toEqual([])
    expect(terminate).toHaveBeenCalledOnce()
  })
})
