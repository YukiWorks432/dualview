import { afterEach, describe, expect, it, vi } from 'vitest'

import { collectTimelineDiffEventTimes, type TimelineDiffFrameScore } from './timelineDiff'
import {
  findTimelineDiffSplit,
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
    expect(findTimelineDiffSplit(input, metadata, eventTimes)).toBe(5)
  })

  it('keeps a single scan if the only common keys are near the ends', () => {
    const { input, metadata, eventTimes, b } = example()
    b.avcKeyTimes = new Set([0, 7, 11])
    expect(findTimelineDiffSplit(input, metadata, eventTimes)).toBeNull()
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
      expect(findTimelineDiffSplit(data.input, data.metadata, data.eventTimes)).toBeNull()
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
  function frame(startTime: number, status: TimelineDiffFrameScore['status'] = 'compared') {
    send({
      type: 'progress',
      jobId: 'job',
      completedFrames: startTime + 1,
      totalFrames: 12,
      frames: [
        {
          startTime,
          endTime: startTime + 1,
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

  it.each(['gap', 'error'])(
    'returns only the contiguous successes before a %s for serial recovery',
    async (failure) => {
      const { tail, frame, terminate } = startTail()
      frame(5)
      frame(6)
      if (failure === 'gap') frame(8)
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
