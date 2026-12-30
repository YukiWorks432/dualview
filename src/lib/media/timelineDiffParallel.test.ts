import { afterEach, describe, expect, it, vi } from 'vitest'

import { collectTimelineDiffEventTimes, type TimelineDiffFrameScore } from './timelineDiff'
import {
  findTimelineDiffPriorityRange,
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
      parallelKeys: { codec: 'avc', times: new Set(keys) },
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

function fiveMinuteExample(period: number) {
  const { input, metadata, a, b } = example()
  input.duration = 300
  for (const clip of [...input.clipsA, ...input.clipsB]) {
    clip.outPoint = clip.endTime = 300
  }
  const times = Array.from({ length: 9001 }, (_, index) => index / 30)
  for (const track of [a, b]) {
    track.frames = times.slice(0, -1).map((timestamp) => ({ timestamp, duration: 1 / 30 }))
    track.parallelKeys!.times = new Set(
      times.filter((_, i) => i % (track === a ? 150 : period) === 0),
    )
  }
  return { input, metadata, times, b }
}

describe('timeline difference partitioning', () => {
  it('selects the common keyframe closest to the middle, preserving the original time grid', () => {
    const { input, metadata, eventTimes } = example()
    expect(planTimelineDiff(input, metadata, eventTimes)?.split).toBe(5)
  })

  it('partitions aligned ProRes at the midpoint and keeps mixed formats on the regular path', () => {
    const { input, metadata, eventTimes, a, b } = example()
    a.parallelKeys = { codec: 'prores', times: new Set(a.frames.map((frame) => frame.timestamp)) }
    expect(planTimelineDiff(input, metadata, eventTimes)).toBeNull()
    b.parallelKeys = { codec: 'prores', times: new Set(b.frames.map((frame) => frame.timestamp)) }
    expect(planTimelineDiff(input, metadata, eventTimes)?.split).toBe(6)
    expect(
      findTimelineDiffPriorityRange(
        { time: 9.5 },
        input,
        metadata,
        eventTimes,
        new Uint8Array(12),
        1,
      ),
    ).toEqual({
      startIndex: 9,
      endIndex: 12,
      keyTime: 9,
    })
    input.clipsB[0].inPoint = 1
    expect(planTimelineDiff(input, metadata, eventTimes)).toBeNull()
  })

  it('keeps a single scan if the only common keys are near the ends', () => {
    const { input, metadata, eventTimes, b } = example()
    b.parallelKeys!.times = new Set([0, 8, 11])
    expect(planTimelineDiff(input, metadata, eventTimes)?.split).toBeNull()
  })

  it('allows one second of preceding decode only if no common middle key exists', () => {
    const { input, metadata, eventTimes, b } = example()
    b.parallelKeys!.times = new Set([0, 7, 11])
    expect(planTimelineDiff(input, metadata, eventTimes)?.split).toBe(7)
    b.parallelKeys!.times.add(4)
    expect(planTimelineDiff(input, metadata, eventTimes)?.split).toBe(4)
  })

  it.each([
    [150, 4500],
    [120, 4200],
    [151, 4530],
  ])(
    'plans a five-minute 30 fps comparison with keyframes every 150 and %i frames',
    (period, expected) => {
      const { input, metadata, times } = fiveMinuteExample(period)
      expect(planTimelineDiff(input, metadata, times)?.split).toBe(expected)
    },
  )

  it('balances the unchecked suffix and keeps original interval indices', () => {
    const { input, metadata, times, b } = fiveMinuteExample(150)
    expect(planTimelineDiff(input, metadata, times, 6000)).toEqual({ split: 4500 })
    input.balanceResume = true
    expect(planTimelineDiff(input, metadata, times, 3000)).toEqual({ split: 6000 })
    expect(planTimelineDiff(input, metadata, times, 6000)).toEqual({ split: 7500 })
    expect(planTimelineDiff(input, metadata, times, 8701)?.split).toBeLessThan(8701)
    expect(planTimelineDiff({ ...input, diagnosticThreeWay: true }, metadata, times)).toEqual({
      split: 3000,
      secondSplit: 6000,
    })
    b.parallelKeys!.times = new Set([0, 150])
    expect(planTimelineDiff({ ...input, diagnosticThreeWay: true }, metadata, times)).toEqual({
      split: 4500,
    })
  })

  it('requires every committed boundary and the original length to resume', () => {
    const intervals = [
      { startTime: 0, endTime: 1 },
      { startTime: 1, endTime: 2 },
    ]
    const resume = { ranges: [{ startIndex: 0, intervals }], totalFrames: 3 }
    expect(matchesResumePoint(resume, [0, 1, 2, 3])).toBe(true)
    expect(matchesResumePoint(resume, [0, 0.9, 2, 3])).toBe(false)
    expect(matchesResumePoint(resume, [0, 1, 2, 3, 4])).toBe(false)
    expect(matchesResumePoint({ ...resume, ranges: [] }, [0, 1, 2, 3])).toBe(false)
    const disjoint = {
      ranges: [
        { startIndex: 0, intervals: [{ startTime: 0, endTime: 1 }] },
        { startIndex: 2, intervals: [{ startTime: 2, endTime: 3 }] },
      ],
      totalFrames: 3,
    }
    expect(matchesResumePoint(disjoint, [0, 1, 2, 3])).toBe(true)
    expect(matchesResumePoint(disjoint, [0, 1, 2.1, 3])).toBe(false)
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
      'source without eligible split keys',
      ({ b }) => {
        b.parallelKeys = undefined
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

function startTail(previewPriority?: TimelineDiffRequest['previewPriority']) {
  const { input, metadata, eventTimes } = example()
  input.previewPriority = previewPriority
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
  const committed: number[] = []
  const tail = startTimelineDiffTail(request, abort.signal, ({ frames }) => {
    committed.push(...frames.map((f) => f.startTime))
  })
  function frame(
    startTime: number,
    status: TimelineDiffFrameScore['status'] = 'compared',
    endTime = startTime + 1,
  ) {
    send({
      type: 'progress',
      jobId: 'job',
      totalFrames: 12,
      range: {
        startIndex: startTime,
        frames: [
          {
            startTime,
            endTime,
            sampleTime: startTime + 0.5,
            differenceRate: 0.125,
            status,
          },
        ],
      },
    })
  }
  const finish = (status: 'partial' | 'complete') =>
    send({ type: 'finished', jobId: 'job', status })
  return { tail, abort, frame, finish, committed, terminate }
}

describe('timeline difference tail delivery', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it.each(['gap', 'error', 'wrong interval'])(
    'returns only the contiguous successes before a %s for serial recovery',
    async (failure) => {
      const { tail, frame, committed, terminate } = startTail()
      frame(5)
      frame(6)
      if (failure === 'gap') frame(8)
      else if (failure === 'wrong interval') frame(7, 'compared', 8.1)
      else frame(7, 'error')
      await tail.wait()
      expect(committed).toEqual([5, 6])
      expect(tail.received).toBe(7)
      expect(terminate).toHaveBeenCalledOnce()
    },
  )

  it('keeps the final compared frames on cancellation and ignores late results', async () => {
    const { tail, abort, frame, finish, committed, terminate } = startTail()
    const settling = tail.wait()
    abort.abort()
    frame(5)
    finish('partial')
    await settling
    frame(6)
    expect(committed).toEqual([5])
    expect(terminate).toHaveBeenCalledOnce()
  })

  it('can prioritize a new seek after a long AVC preview while waiting at the split', async () => {
    vi.useFakeTimers()
    const { tail, frame, committed, terminate } = startTail('avc')
    let seekPending = false
    const waiting = tail.wait(() => !seekPending)
    await vi.advanceTimersByTimeAsync(4600)
    tail.previewActivity(true)
    await vi.advanceTimersByTimeAsync(12000)
    tail.previewActivity(false)
    await vi.advanceTimersByTimeAsync(700)
    seekPending = true
    tail.notifyPriority()
    expect(await waiting).toBe(false)
    expect(terminate).not.toHaveBeenCalled()
    frame(5)
    expect(committed).toEqual([5])
    tail.stop()
  })

  it.each(['resume', 'cancel'])(
    'recovers an unresponsive AVC tail after preview %s',
    async (action) => {
      vi.useFakeTimers()
      const { tail, abort, terminate } = startTail('avc')
      tail.previewActivity(true)
      const waiting = tail.wait()
      await vi.advanceTimersByTimeAsync(9000)
      if (action === 'cancel') abort.abort()
      else tail.previewActivity(false)
      await vi.advanceTimersByTimeAsync(4999)
      expect(terminate).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await waiting
      expect(tail.failure).toBe('timeout')
      expect(terminate).toHaveBeenCalledOnce()
    },
  )

  it('counts the time already spent waiting when a paused AVC seek repeats', async () => {
    vi.useFakeTimers()
    const { tail, terminate } = startTail('avc')
    let changed = false
    const waiting = tail.wait(() => !changed)
    await vi.advanceTimersByTimeAsync(4000)
    tail.previewActivity(false)
    changed = true
    tail.notifyPriority()
    expect(await waiting).toBe(false)
    // 同じ位置を再指定しても、350 ms の猶予と残りの1秒だけ待つ。
    const resumed = tail.wait()
    await vi.advanceTimersByTimeAsync(1349)
    expect(terminate).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(terminate).toHaveBeenCalledOnce()
    await resumed
    expect(tail.failure).toBe('timeout')
  })

  it('excludes overlapping AVC seeks and their shared grace period just once', async () => {
    vi.useFakeTimers()
    const { tail, frame, committed, terminate } = startTail('avc')
    const waiting = tail.wait()
    await vi.advanceTimersByTimeAsync(4200)
    frame(5)
    await vi.advanceTimersByTimeAsync(3000)
    tail.previewActivity(false)
    await vi.advanceTimersByTimeAsync(100)
    tail.previewActivity(false, true)
    await vi.advanceTimersByTimeAsync(3200)
    tail.previewActivity(false)
    await vi.advanceTimersByTimeAsync(200)
    tail.previewActivity(false)
    await vi.advanceTimersByTimeAsync(2349)
    expect(terminate).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(terminate).toHaveBeenCalledOnce()
    await waiting
    expect(tail.failure).toBe('timeout')
    expect(committed).toEqual([5])
  })

  it('keeps a responsive ProRes tail across a long paused scrub', async () => {
    vi.useFakeTimers()
    const { tail, frame, committed, terminate } = startTail('prores')
    let changed = false
    const waiting = tail.wait(() => !changed)
    await vi.advanceTimersByTimeAsync(2300)
    changed = true
    tail.previewActivity(false)
    tail.notifyPriority()
    expect(await waiting).toBe(false)
    // 確定済みの範囲をドラッグしている間は、親も子も復号を休む。
    for (let i = 0; i < 60; i++) {
      await vi.advanceTimersByTimeAsync(100)
      tail.previewActivity(false)
      tail.notifyPriority()
    }
    await vi.advanceTimersByTimeAsync(350)
    const resumed = tail.wait()
    await vi.advanceTimersByTimeAsync(200)
    frame(5)
    expect(committed).toEqual([5])
    expect(terminate).not.toHaveBeenCalled()
    tail.stop()
    await resumed
  })

  it('counts ProRes playback but excludes paused seek time from the same stall timeout', async () => {
    vi.useFakeTimers()
    const { tail, terminate } = startTail('prores')
    const waiting = tail.wait()
    await vi.advanceTimersByTimeAsync(3500)
    tail.previewActivity(false)
    await vi.advanceTimersByTimeAsync(100)
    // 再生するとシークの猶予中でも ProRes の復号は再開する。
    tail.previewActivity(true)
    await vi.advanceTimersByTimeAsync(1000)
    tail.previewActivity(false)
    await vi.advanceTimersByTimeAsync(849)
    expect(terminate).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(terminate).toHaveBeenCalledOnce()
    await waiting
    expect(tail.failure).toBe('timeout')
  })

  it('starts a stall timeout only when the first worker needs the tail', async () => {
    vi.useFakeTimers()
    const { tail, frame, committed, terminate } = startTail()
    await vi.advanceTimersByTimeAsync(60000)
    frame(5)
    expect(committed).toEqual([5])
    const next = tail.wait()
    await vi.advanceTimersByTimeAsync(5000)
    await next
    expect(tail.failure).toBe('timeout')
    expect(terminate).toHaveBeenCalledOnce()
  })
})
