import { ALL_FORMATS, BlobSource, CanvasSink, EncodedPacketSink, Input } from 'mediabunny'

import type { TimelineClip } from '../../types'
import { ensureProResDecoder } from './prores'
import { calculateMediaTime, findActiveClip } from './timeline'
import {
  collectTimelineDiffEventTimes,
  findFrameAtMediaTime,
  timelineDiffHistogramRate,
  timelineDiffScoreAtThreshold,
  type FrameTiming,
  type TimelineDiffFrameScore,
} from './timelineDiff'
import {
  createTimelineFrameReader,
  hasDistinctTimestamps,
  type FrameRequest,
} from './timelineDiffFrameReader'
import { calculateTimelineDiffHistogram } from './timelineDiffHistogram'
import {
  planTimelineDiff,
  matchesResumePoint,
  type ResumePoint,
  type TimelineDiffRange,
  startTimelineDiffTail,
  type SourceMetadata,
  type TailRequest,
  type TimelineDiffRequest,
  type TimelineDiffSource,
  type TimelineDiffWorkerResponse,
  type TimelineDiffProfile,
} from './timelineDiffParallel'
import { createUhdScaler } from './timelineDiffScale'

type WorkerRequest =
  | { type: 'analyze'; jobId: string; input: TimelineDiffRequest; resume?: ResumePoint }
  | TailRequest
  | { type: 'previewActivity'; jobId: string; playing: boolean }
  | { type: 'cancel'; jobId: string }

interface OpenVideoInput {
  input: Input
  track: NonNullable<Awaited<ReturnType<Input['getPrimaryVideoTrack']>>>
}

interface PairWorkspace {
  clipA: TimelineClip
  clipB: TimelineClip
  a: FrameReader
  b: FrameReader
  width: number
  height: number
  readback: TimelineDiffRequest['readback']
  packed: OffscreenCanvasRenderingContext2D | null
}

interface FrameReader {
  track: OpenVideoInput['track']
  input: Input
  pixels: ReturnType<typeof createTimelineFrameReader>
}

// 先読みで保持するデコード画像の大きさは、今回の検証範囲である4Kまでに抑える。
const MAX_ORDERED_DECODE_PIXELS = 4096 * 2160

class StaleResumeError extends Error {}
class UnsupportedMediaError extends Error {}
class CancelledAnalysisError extends Error {}

const jobs = new Map<string, AbortController>()
// 解析ごとに専用 Worker を使う。シーク直後は次のコマ送りにも余裕を残す。
let playing = false
let previewUntil = 0

self.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const message = event.data
  if (message.type === 'previewActivity') {
    if (!jobs.has(message.jobId)) return
    playing = message.playing
    previewUntil = performance.now() + 350
    return
  }
  if (message.type === 'cancel') {
    jobs.get(message.jobId)?.abort()
    return
  }
  const controller = new AbortController()
  jobs.set(message.jobId, controller)
  void analyze(message, controller.signal)
})

function isCancelled(jobId: string): boolean {
  return jobs.get(jobId)?.signal.aborted ?? false
}

function assertNotCancelled(jobId: string): void {
  if (isCancelled(jobId)) throw new CancelledAnalysisError('Analysis cancelled')
}

function post(message: TimelineDiffWorkerResponse): void {
  self.postMessage(message)
}

async function openVideoInput(source: TimelineDiffSource): Promise<OpenVideoInput> {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(source.file) })
  try {
    if (!(await input.canRead())) throw new UnsupportedMediaError('Unsupported video container')

    const track = await input.getPrimaryVideoTrack()
    if (!track) throw new UnsupportedMediaError('No video track was found')

    if ((await track.getCodec()) === 'prores') await ensureProResDecoder()
    if (!(await track.canDecode())) {
      throw new UnsupportedMediaError('This browser cannot decode the video for analysis')
    }

    return { input, track }
  } catch (error) {
    input.dispose()
    throw error
  }
}

function normalizeFrameTimings(packets: FrameTiming[], trackEnd: number): FrameTiming[] {
  const uniquePackets = packets.filter(
    (packet, index) => index === 0 || packet.timestamp !== packets[index - 1].timestamp,
  )

  return uniquePackets.flatMap((packet, index) => {
    const nextTimestamp = uniquePackets[index + 1]?.timestamp
    const duration =
      packet.duration > 0 && Number.isFinite(packet.duration)
        ? packet.duration
        : nextTimestamp !== undefined && nextTimestamp > packet.timestamp
          ? nextTimestamp - packet.timestamp
          : trackEnd - packet.timestamp

    return duration > 0 && Number.isFinite(duration)
      ? [{ timestamp: packet.timestamp, duration }]
      : []
  })
}

async function readSourceMetadata(
  source: TimelineDiffSource,
  jobId: string,
  collectKeys: boolean,
): Promise<SourceMetadata> {
  const { input, track } = await openVideoInput(source)
  try {
    const [displayWidth, displayHeight, trackEnd, codedWidth, codedHeight] = await Promise.all([
      track.getDisplayWidth(),
      track.getDisplayHeight(),
      track.computeDuration(),
      track.getCodedWidth(),
      track.getCodedHeight(),
    ])
    const packetSink = new EncodedPacketSink(track)
    const packets: FrameTiming[] = []
    let hasDeltaFrames = false
    const codec = await track.getCodec()
    const avcKeyTimes =
      collectKeys && !source.hasAlpha && codec === 'avc' ? new Set<number>() : undefined

    for await (const packet of packetSink.packets(undefined, undefined, { metadataOnly: true })) {
      assertNotCancelled(jobId)
      hasDeltaFrames ||= packet.type === 'delta'
      if (packet.type === 'key') avcKeyTimes?.add(packet.timestamp)
      packets.push({ timestamp: packet.timestamp, duration: packet.duration })
    }

    packets.sort((a, b) => a.timestamp - b.timestamp)
    return {
      avcKeyTimes,
      frames: normalizeFrameTimings(packets, trackEnd),
      displayWidth,
      displayHeight,
      orderedRead:
        (hasDeltaFrames || codec === 'prores') &&
        codedWidth * codedHeight <= MAX_ORDERED_DECODE_PIXELS &&
        hasDistinctTimestamps(packets),
    }
  } finally {
    input.dispose()
  }
}

async function scanSources(
  sources: TimelineDiffSource[],
  jobId: string,
  collectKeys: boolean,
): Promise<Map<string, SourceMetadata>> {
  const result = new Map<string, SourceMetadata>()
  for (const source of sources) {
    assertNotCancelled(jobId)
    if (source.type !== 'video') {
      result.set(source.id, {
        frames: [],
        displayWidth: 0,
        displayHeight: 0,
        orderedRead: false,
        unsupportedReason: 'Image clips are not supported by video analysis',
      })
      continue
    }

    try {
      result.set(source.id, await readSourceMetadata(source, jobId, collectKeys))
    } catch (error) {
      if (error instanceof CancelledAnalysisError) throw error
      result.set(source.id, {
        frames: [],
        displayWidth: 0,
        displayHeight: 0,
        orderedRead: false,
        unsupportedReason: error instanceof Error ? error.message : 'Video analysis is unavailable',
      })
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  return result
}

function getComparisonSize(
  metadataA: SourceMetadata,
  metadataB: SourceMetadata,
  resolution: 'standard' | 'detailed',
): { width: number; height: number } {
  const sourceWidth = Math.max(metadataA.displayWidth, metadataB.displayWidth)
  const sourceHeight = Math.max(metadataA.displayHeight, metadataB.displayHeight)
  if (sourceWidth <= 0 || sourceHeight <= 0) {
    throw new UnsupportedMediaError('Video display dimensions are unavailable')
  }

  const scale =
    resolution === 'standard' ? Math.min(1, 640 / Math.max(sourceWidth, sourceHeight)) : 1
  return {
    width: Math.max(1, Math.round(sourceWidth * scale)),
    height: Math.max(1, Math.round(sourceHeight * scale)),
  }
}

async function createPairWorkspace(
  clipA: TimelineClip,
  clipB: TimelineClip,
  sourceA: TimelineDiffSource,
  sourceB: TimelineDiffSource,
  metadataA: SourceMetadata,
  metadataB: SourceMetadata,
  request: TimelineDiffRequest,
  aligned: boolean,
  profile?: TimelineDiffProfile,
): Promise<PairWorkspace> {
  const size = getComparisonSize(metadataA, metadataB, request.resolution)
  const readback = request.readback ?? 'packed'
  const openedA = await openVideoInput(sourceA)
  let openedB: OpenVideoInput
  try {
    openedB = await openVideoInput(sourceB)
  } catch (error) {
    openedA.input.dispose()
    throw error
  }

  try {
    const scale =
      request.separateScale &&
      request.resolution === 'standard' &&
      !clipA.reverse &&
      !clipB.reverse &&
      !sourceA.hasAlpha &&
      !sourceB.hasAlpha &&
      [metadataA, metadataB].every(
        (m) =>
          m.avcKeyTimes && m.orderedRead && m.displayWidth === 3840 && m.displayHeight === 2160,
      )
        ? createUhdScaler(request.frequentReadback, profile, aligned && readback === 'packed')
        : null
    const packed = scale?.packed ?? null
    return {
      clipA,
      clipB,
      a: createFrameReader(
        openedA,
        size,
        sourceA.hasAlpha,
        metadataA.orderedRead,
        clipA,
        scale,
        0,
        profile,
      ),
      b: createFrameReader(
        openedB,
        size,
        sourceB.hasAlpha,
        metadataB.orderedRead,
        clipB,
        scale,
        packed ? size.height : 0,
        profile,
      ),
      readback: aligned && scale ? readback : 'individual',
      packed,
      width: size.width,
      height: size.height,
    }
  } catch (error) {
    openedA.input.dispose()
    openedB.input.dispose()
    throw error
  }
}

function createFrameReader(
  { input, track }: OpenVideoInput,
  size: { width: number; height: number },
  hasAlpha: boolean,
  orderedRead: boolean,
  clip: TimelineClip,
  scale: ReturnType<typeof createUhdScaler>,
  y: number,
  profile?: TimelineDiffProfile,
): FrameReader {
  const sink = new CanvasSink(track, { ...size, fit: 'contain', alpha: hasAlpha, poolSize: 1 })
  const sequentialEnd = orderedRead && !clip.reverse ? clip.outPoint : undefined
  return {
    input,
    track,
    pixels: createTimelineFrameReader(scale ? scale(track, sink, y) : sink, sequentialEnd, profile),
  }
}

// コンテナのキー情報だけで先行デコード量を決めず、実際のパケットでも確認する。
async function canStartTail(
  pair: PairWorkspace,
  timestamp: number,
  common = false,
): Promise<boolean> {
  const keys = await Promise.all(
    [pair.a, pair.b].map(({ track }) =>
      new EncodedPacketSink(track).getKeyPacket(timestamp, { verifyKeyPackets: true }),
    ),
  )
  return (
    keys.every((key) => key && key.timestamp <= timestamp && timestamp - key.timestamp <= 1) &&
    (common
      ? keys.every((key) => key?.timestamp === timestamp)
      : keys.some((key) => key?.timestamp === timestamp))
  )
}

function getFrameRequest(
  clip: TimelineClip,
  frames: readonly FrameTiming[],
  sampleTime: number,
): FrameRequest | null {
  const time = calculateMediaTime(sampleTime, clip)
  if (time === null) return null
  const timing = findFrameAtMediaTime(frames, time)
  return timing ? { time, timing } : null
}

function makeScore(
  startTime: number,
  endTime: number,
  clipA: TimelineClip | null,
  clipB: TimelineClip | null,
  status: TimelineDiffFrameScore['status'],
  reason?: string,
  differenceRate: number | null = null,
): TimelineDiffFrameScore {
  return {
    startTime,
    endTime,
    sampleTime: startTime + (endTime - startTime) / 2,
    differenceRate,
    status,
    ...(reason ? { reason } : {}),
    ...(clipA ? { clipAId: clipA.id } : {}),
    ...(clipB ? { clipBId: clipB.id } : {}),
  }
}

async function readPair(
  { a, b, width, height, readback, packed }: PairWorkspace,
  frameA: FrameRequest,
  frameB: FrameRequest,
  profile?: TimelineDiffProfile,
) {
  if (readback === 'individual') {
    const results = await Promise.allSettled([a.pixels.read(frameA), b.pixels.read(frameB)])
    const [left, right] = results
    if (left.status === 'rejected') throw left.reason
    if (right.status === 'rejected') throw right.reason
    return [left.value, right.value] as const
  }

  const [left, right] = await Promise.allSettled([
    a.pixels.prepare(frameA),
    b.pixels.prepare(frameB),
  ])
  if (left.status === 'rejected') throw left.reason
  if (right.status === 'rejected') throw right.reason
  const leftFrame = left.value
  const rightFrame = right.value
  const packedA = packed !== null && leftFrame.canvas === packed.canvas
  const packedB = packed !== null && rightFrame.canvas === packed.canvas
  if (packed && (packedA || packedB) && packed.isContextLost()) {
    const [aResult, bResult] = await Promise.allSettled([
      a.pixels.readUnscaled(frameA),
      b.pixels.readUnscaled(frameB),
    ])
    if (aResult.status === 'rejected') throw aResult.reason
    if (bResult.status === 'rejected') throw bResult.reason
    return [aResult.value, bResult.value] as const
  }
  if (packed && packedA && packedB) {
    const start = profile ? performance.now() : 0
    const { data } = packed.getImageData(0, 0, width, height * 2)
    if (profile) {
      profile.readbackMs += performance.now() - start
      profile.readbacks++
    }
    const boundary = width * height * 4
    return [
      { data: data.subarray(0, boundary), opaque: true },
      { data: data.subarray(boundary), opaque: true },
    ] as const
  }

  return [
    a.pixels.readPixels(leftFrame, 0, packedA ? height : undefined),
    b.pixels.readPixels(rightFrame, packedB ? height : 0, packedB ? height : undefined),
  ] as const
}

function validateSavedTail(
  range: TimelineDiffRange | undefined,
  times: number[],
  firstIndex: number,
  request: TimelineDiffRequest,
): TimelineDiffRange | undefined {
  if (!range || range.startIndex < firstIndex || !range.frames.length) return undefined
  return range.frames.every((frame, i) => {
    const index = range.startIndex + i
    return (
      frame.startTime === times[index] &&
      frame.endTime === times[index + 1] &&
      frame.status === 'compared' &&
      frame.clipAId === request.clipsA[0]?.id &&
      frame.clipBId === request.clipsB[0]?.id &&
      frame.histogram !== undefined
    )
  })
    ? range
    : undefined
}

async function analyze(
  message: Extract<WorkerRequest, { type: 'analyze' | 'tail' }>,
  signal: AbortSignal,
): Promise<void> {
  const { jobId, input: request } = message
  const tails: ReturnType<typeof startTimelineDiffTail>[] = []
  const profile: TimelineDiffProfile | undefined = request.profile
    ? {
        metadataMs: 0,
        frameWaitMs: 0,
        scaleMs: 0,
        scaledFrames: 0,
        readbackMs: 0,
        readbacks: 0,
        compareMs: 0,
        tailWaitMs: 0,
      }
    : undefined
  const childProfiles: TimelineDiffProfile[] = []
  function stopTails() {
    for (const [partition, tail] of tails.splice(0).entries()) {
      tail.stop()
      if (request.previewTail) post({ type: 'preview', jobId, partition, range: null })
    }
  }
  const sources = new Map(request.sources.map((source) => [source.id, source]))
  const mediaIds = new Set([...request.clipsA, ...request.clipsB].map((clip) => clip.mediaId))
  let workspace: PairWorkspace | null = null
  const resume = message.type === 'analyze' ? message.resume : undefined
  let resumable = !!resume
  let tailFrames = 0
  let reusedFrames = 0
  let savedTail: TimelineDiffRange | undefined
  let fallback: { reason: string; index: number } | undefined
  let completedFrames = 0
  let totalFrames = 0
  let batch: TimelineDiffFrameScore[] = []
  let lastProgressAt = Date.now()
  let workerTime: number | undefined
  let outcome: Extract<TimelineDiffWorkerResponse, { type: 'finished' }>

  const flushProgress = () => {
    if (batch.length === 0) return
    post({
      type: 'progress',
      jobId,
      completedFrames,
      totalFrames,
      frames: batch,
      workerTime,
    })
    batch = []
    lastProgressAt = Date.now()
  }

  const disposeWorkspace = async () => {
    if (!workspace) return
    const { a, b } = workspace
    workspace = null
    a.input.dispose()
    b.input.dispose()
    await Promise.allSettled([a.pixels.close(), b.pixels.close()])
  }

  try {
    if (typeof OffscreenCanvas === 'undefined') {
      throw new UnsupportedMediaError('OffscreenCanvas is not supported in this browser')
    }
    if (request.clipsA.length === 0 || request.clipsB.length === 0) {
      throw new UnsupportedMediaError('Add video clips to both A and B tracks before analysis')
    }

    const metadataStart = profile ? performance.now() : 0
    const scanList = [...mediaIds]
      .map((id) => sources.get(id))
      .filter((source): source is TimelineDiffSource => source !== undefined)
    const metadataByMediaId =
      message.type === 'tail'
        ? message.metadata
        : await scanSources(scanList, jobId, request.resolution === 'standard')
    const eventTimes =
      message.type === 'tail'
        ? message.eventTimes
        : collectTimelineDiffEventTimes(
            request.duration,
            request.clipsA,
            request.clipsB,
            new Map([...metadataByMediaId].map(([id, metadata]) => [id, metadata.frames])),
          )
    totalFrames = Math.max(0, eventTimes.length - 1)

    const firstIndex =
      message.type === 'tail' ? message.startIndex : (resume?.intervals.length ?? 0)
    if (resume && !matchesResumePoint(resume, eventTimes)) {
      throw new StaleResumeError('The frame timing changed. Run a new analysis.')
    }
    const plan =
      message.type === 'analyze'
        ? planTimelineDiff(request, metadataByMediaId, eventTimes, firstIndex)
        : null
    resumable = plan !== null
    savedTail = resumable
      ? validateSavedTail(resume?.savedTail, eventTimes, firstIndex, request)
      : undefined
    if (resume && !resumable) {
      throw new StaleResumeError('The frame timing changed. Run a new analysis.')
    }
    const endIndex = message.type === 'tail' ? (message.endIndex ?? totalFrames) : totalFrames
    if (profile) profile.metadataMs = performance.now() - metadataStart
    completedFrames = firstIndex
    const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
    let split = plan?.split ?? null
    const secondSplit = savedTail ? undefined : plan?.secondSplit
    if (savedTail) {
      // 後半の未解析部分だけを別Workerに渡せる最初の共通キーを探す。
      const a = metadataByMediaId.get(request.clipsA[0].mediaId)?.avcKeyTimes
      const b = metadataByMediaId.get(request.clipsB[0].mediaId)?.avcKeyTimes
      split = null
      const next = savedTail.startIndex + savedTail.frames.length
      if (request.parallel && a && b && request.duration - eventTimes[next] >= 10) {
        for (let index = next; index < totalFrames; index++) {
          if (eventTimes[index] - eventTimes[next] > 1) break
          if (a.has(eventTimes[index]) && b.has(eventTimes[index])) {
            split = index
            break
          }
        }
      }
    }
    const canSplit =
      split !== null &&
      firstIndex < split &&
      navigator.hardwareConcurrency >= (secondSplit === undefined ? 4 : 6) &&
      (memory === undefined || memory > 4)
    if (message.type === 'analyze' && request.parallel && !canSplit && !savedTail) {
      fallback = {
        reason: split === null ? 'ineligible' : firstIndex >= split ? 'past-split' : 'device',
        index: firstIndex,
      }
    }
    for (let index = firstIndex; index < endIndex; index++) {
      // 再生中も解析を進める。停止・シーク時は先読みを解放し、連続操作が終わるのを待つ。
      if (playing) await new Promise<void>((resolve) => setTimeout(resolve, 80))
      if (!playing && performance.now() < previewUntil) {
        await disposeWorkspace()
        while (!playing && performance.now() < previewUntil) {
          assertNotCancelled(jobId)
          await new Promise<void>((resolve) => setTimeout(resolve, 80))
        }
      }
      assertNotCancelled(jobId)
      if (savedTail?.startIndex === index) {
        await disposeWorkspace()
        assertNotCancelled(jobId)
        flushProgress()
        workerTime = undefined
        reusedFrames = savedTail.frames.length
        completedFrames = index + reusedFrames
        batch = savedTail.frames.map((frame) =>
          timelineDiffScoreAtThreshold(frame, request.colorThreshold),
        )
        savedTail = undefined
        flushProgress()
        index = completedFrames - 1
        continue
      }
      if (tails.length && index === split) {
        await disposeWorkspace()
        flushProgress()
        workerTime = undefined
        for (const [part, tail] of tails.entries()) {
          const limit = (part === 0 ? secondSplit : undefined) ?? totalFrames
          while (index < limit) {
            const waitStart = profile ? performance.now() : 0
            const frames = await tail.take()
            if (profile) profile.tailWaitMs += performance.now() - waitStart
            assertNotCancelled(jobId)
            if (frames.length === 0) break
            tailFrames += frames.length
            index += frames.length
            completedFrames = index
            batch = frames
            flushProgress()
          }
          if (profile && index === limit) await tail.take()
          assertNotCancelled(jobId)
          if (tail.profile) childProfiles.push(...tail.profile)
          if (index < limit) {
            fallback = { reason: tail.failure ?? 'incomplete', index }
            break
          }
        }
        stopTails()
        if (index >= endIndex) break
      }
      const startTime = eventTimes[index]
      const endTime = eventTimes[index + 1]
      if (endTime - startTime <= 1e-7) continue

      const sampleTime = startTime + (endTime - startTime) / 2
      const clipA = findActiveClip(request.clipsA, sampleTime)
      const clipB = findActiveClip(request.clipsB, sampleTime)
      const sourceA = clipA ? sources.get(clipA.mediaId) : undefined
      const sourceB = clipB ? sources.get(clipB.mediaId) : undefined
      const metadataA = clipA ? metadataByMediaId.get(clipA.mediaId) : undefined
      const metadataB = clipB ? metadataByMediaId.get(clipB.mediaId) : undefined

      let score: TimelineDiffFrameScore
      if (!clipA || !clipB) {
        const reason =
          !clipA && !clipB
            ? 'No A or B clip is active'
            : !clipA
              ? 'No A clip is active'
              : 'No B clip is active'
        score = makeScore(startTime, endTime, clipA, clipB, 'missing', reason)
        await disposeWorkspace()
      } else if (!sourceA || !sourceB || !metadataA || !metadataB) {
        score = makeScore(
          startTime,
          endTime,
          clipA,
          clipB,
          'missing',
          'Media source is unavailable',
        )
        await disposeWorkspace()
      } else if (sourceA.type !== 'video' || sourceB.type !== 'video') {
        score = makeScore(
          startTime,
          endTime,
          clipA,
          clipB,
          'unsupported',
          'Both active clips must be videos',
        )
        await disposeWorkspace()
      } else if (metadataA.unsupportedReason || metadataB.unsupportedReason) {
        score = makeScore(
          startTime,
          endTime,
          clipA,
          clipB,
          'unsupported',
          metadataA.unsupportedReason ?? metadataB.unsupportedReason,
        )
        await disposeWorkspace()
      } else {
        const frameA = getFrameRequest(clipA, metadataA.frames, sampleTime)
        const frameB = getFrameRequest(clipB, metadataB.frames, sampleTime)

        if (!frameA || !frameB) {
          const reason =
            !frameA && !frameB
              ? 'Neither video has a displayed frame'
              : !frameA
                ? 'A has no displayed frame'
                : 'B has no displayed frame'
          score = makeScore(startTime, endTime, clipA, clipB, 'missing', reason)
          // 同一クリップ内の記録時刻の隙間は欠落として残し、次の提示時刻を照合する。
          if (workspace && (workspace.clipA !== clipA || workspace.clipB !== clipB)) {
            await disposeWorkspace()
          }
        } else {
          try {
            if (!workspace || workspace.clipA !== clipA || workspace.clipB !== clipB) {
              await disposeWorkspace()
              workspace = await createPairWorkspace(
                clipA,
                clipB,
                sourceA,
                sourceB,
                metadataA,
                metadataB,
                request,
                plan !== null || message.type === 'tail',
                profile,
              )
            }

            assertNotCancelled(jobId)
            // poolSize が1のため、両側を読み終えるまで反復を進めない。
            const frameStart = profile ? performance.now() : 0
            const [resultA, resultB] = await readPair(workspace, frameA, frameB, profile)
            if (profile) profile.frameWaitMs += performance.now() - frameStart
            assertNotCancelled(jobId)
            const compareStart = profile ? performance.now() : 0
            const histogram = calculateTimelineDiffHistogram(
              resultA.data,
              resultB.data,
              resultA.opaque && resultB.opaque,
            )
            if (profile) profile.compareMs += performance.now() - compareStart
            score = makeScore(
              startTime,
              endTime,
              clipA,
              clipB,
              'compared',
              undefined,
              timelineDiffHistogramRate(histogram, request.colorThreshold),
            )
            score.histogram = histogram
          } catch (error) {
            if (error instanceof CancelledAnalysisError) throw error
            score = makeScore(
              startTime,
              endTime,
              clipA,
              clipB,
              error instanceof UnsupportedMediaError ? 'unsupported' : 'error',
              error instanceof Error ? error.message : 'Frame comparison failed',
            )
            await disposeWorkspace()
          }
        }
      }

      if (tails.length && score.status !== 'compared') {
        // 並列時の資源不足と素材固有の失敗を区別するため、単独で同じ区間を再試行する。
        fallback = { reason: 'parent-error', index }
        stopTails()
        index--
        continue
      }
      batch.push(score)
      workerTime = endTime
      completedFrames = index + 1
      if (index === firstIndex && canSplit && score.status !== 'compared') {
        fallback = { reason: 'first-frame', index }
      }
      if (
        index === firstIndex &&
        canSplit &&
        split !== null &&
        workspace &&
        metadataA &&
        score.status === 'compared'
      ) {
        flushProgress()
        try {
          const starts = secondSplit === undefined ? [split] : [split, secondSplit]
          const pair = workspace
          const valid = await Promise.all(
            starts.map((start) =>
              canStartTail(
                pair,
                metadataA.frames[start].timestamp,
                secondSplit !== undefined || savedTail !== undefined,
              ),
            ),
          )
          assertNotCancelled(jobId)
          if (valid.every(Boolean)) {
            for (const [part, startIndex] of starts.entries()) {
              tails.push(
                startTimelineDiffTail(
                  {
                    type: 'tail',
                    jobId,
                    input: request,
                    metadata: metadataByMediaId,
                    eventTimes,
                    startIndex,
                    endIndex: starts[part + 1],
                  },
                  signal,
                  request.previewTail
                    ? (range) => post({ type: 'preview', jobId, partition: part, range })
                    : undefined,
                ),
              )
            }
          } else {
            fallback = { reason: 'keyframe', index }
          }
        } catch {
          stopTails()
          assertNotCancelled(jobId)
          fallback = { reason: 'startup', index }
          // 子Workerを起動できない環境ではそのまま全編を走査する。
        }
      }
      if (batch.length >= 1024 || Date.now() - lastProgressAt >= 500) flushProgress()
      if (index % 16 === 15) await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }

    outcome = {
      type: 'finished',
      jobId,
      status: 'complete',
      splitIndex: split ?? undefined,
      secondSplitIndex: secondSplit,
      tailFrames,
      reusedFrames,
      profile: profile ? [profile, ...childProfiles] : undefined,
      fallback,
      message: `Compared ${completedFrames} timeline intervals. Unavailable intervals remain marked in the lane.`,
    }
  } catch (error) {
    if (error instanceof CancelledAnalysisError || isCancelled(jobId)) {
      outcome = {
        type: 'finished',
        jobId,
        status: 'partial',
        resumable,
        savedTail: savedTail ?? (tails.length === 1 ? tails[0].savedRange : undefined),
        message: 'Analysis cancelled. Results cover the inspected portion only.',
      }
    } else if (error instanceof StaleResumeError) {
      outcome = { type: 'finished', jobId, status: 'stale', message: error.message }
    } else {
      const unsupported = error instanceof UnsupportedMediaError
      outcome = {
        type: 'finished',
        jobId,
        status: unsupported ? 'unsupported' : 'error',
        message: error instanceof Error ? error.message : 'Timeline difference analysis failed',
      }
    }
  } finally {
    stopTails()
    await disposeWorkspace()
    jobs.delete(jobId)
  }
  flushProgress()
  post(outcome)
  self.close()
}
