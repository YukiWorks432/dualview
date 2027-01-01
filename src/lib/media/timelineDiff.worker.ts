import { ALL_FORMATS, BlobSource, CanvasSink, EncodedPacketSink, Input } from 'mediabunny'

import type { TimelineClip } from '../../types'
import { ensureProResDecoder } from './prores'
import { calculateMediaTime, findActiveClip } from './timeline'
import {
  collectTimelineDiffEventTimes,
  timelineDiffHistogramRate,
  type FrameTiming,
  type TimelineDiffFrameScore,
} from './timelineDiff'
import {
  createTimelineFrameReader,
  getFrameRequest,
  hasDistinctTimestamps,
  type FrameRequest,
} from './timelineDiffFrameReader'
import { calculateTimelineDiffHistogram } from './timelineDiffHistogram'
import {
  createAvcOverviewControl,
  selectTimelineDiffOverview,
  timelineDiffOverviewBudgetMs,
} from './timelineDiffOverview'
import {
  TIMELINE_DIFF_PREVIEW_GRACE_MS,
  planTimelineDiff,
  findTimelineDiffPriorityRange,
  matchesResumePoint,
  type ResumePoint,
  startTimelineDiffTail,
  type SourceMetadata,
  type TailRequest,
  type TimelineDiffRange,
  type TimelineDiffRequest,
  type TimelineDiffSource,
  type TimelineDiffWorkerResponse,
  type TimelineDiffProfile,
  type TimelineDiffPriority,
} from './timelineDiffParallel'
import { createTimelineDiffScaler, isSupportedHevcScaleDepth } from './timelineDiffScale'
import {
  encodeTimelineDiffThumbnail,
  sampleTimelineDiffThumbnail,
} from './timelineDiffThumbnailPixels'
import type { TimelineDiffThumbnail, TimelineDiffThumbnailRequest } from './timelineDiffThumbnails'

type WorkerRequest =
  | { type: 'analyze'; jobId: string; input: TimelineDiffRequest; resume?: ResumePoint }
  | TailRequest
  | TimelineDiffThumbnailRequest
  | { type: 'previewActivity'; jobId: string; playing: boolean; seeking?: boolean }
  | { type: 'priority'; jobId: string; priority: TimelineDiffPriority }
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
  batched: OffscreenCanvasRenderingContext2D | null
  batchContextLost: boolean
  setPackedOffset?: (offset: number) => void
}

// 描画面と取得配列は、640×360の8組分までに抑える。
const MAX_BATCH_PIXELS_PER_SOURCE = 640 * 360 * 8
const MAX_BATCH_HEIGHT = 8192
const GPU_READBACK_BATCH_SIZE = 8

interface PendingPair {
  index: number
  a: FrameRequest
  b: FrameRequest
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
let priority: TimelineDiffPriority | undefined
let notifyPriority: (() => void) | undefined
let forwardPreview: ((playing: boolean, seeking: boolean) => void) | undefined

self.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const message = event.data
  if (message.type === 'previewActivity') {
    if (!jobs.has(message.jobId)) return
    const seeking = message.seeking === true
    playing = message.playing || seeking
    previewUntil = performance.now() + TIMELINE_DIFF_PREVIEW_GRACE_MS
    forwardPreview?.(message.playing, seeking)
    return
  }
  if (message.type === 'cancel') {
    jobs.get(message.jobId)?.abort()
    return
  }
  if (message.type === 'thumbnails') {
    void readRequestedThumbnails(message)
    return
  }
  if (message.type === 'priority') {
    if (jobs.has(message.jobId)) {
      priority = message.priority
      notifyPriority?.()
    }
    return
  }
  priority = message.input.priority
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

async function openVideoInput(
  source: TimelineDiffSource,
  signal?: AbortSignal,
): Promise<OpenVideoInput> {
  signal?.throwIfAborted()
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(source.file) })
  const dispose = () => input.dispose()
  signal?.addEventListener('abort', dispose, { once: true })
  try {
    if (!(await input.canRead())) throw new UnsupportedMediaError('Unsupported video container')

    const track = await input.getPrimaryVideoTrack()
    if (!track) throw new UnsupportedMediaError('No video track was found')

    if ((await track.getCodec()) === 'prores') await ensureProResDecoder()
    if (!(await track.canDecode())) {
      throw new UnsupportedMediaError('This browser cannot decode the video for analysis')
    }

    signal?.throwIfAborted()
    return { input, track }
  } catch (error) {
    dispose()
    throw error
  } finally {
    signal?.removeEventListener('abort', dispose)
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
  collectOverview: boolean,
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
    let scaleFormat: SourceMetadata['scaleFormat']
    if (collectKeys && !source.hasAlpha && displayHeight === 2160) {
      if (codec === 'avc' && displayWidth === 3840) scaleFormat = 'uhd-avc'
      if (codec === 'avc' && displayWidth === 4096) scaleFormat = 'dci-avc'
      if (codec === 'hevc' && displayWidth === 3840) {
        const config = await track.getDecoderConfig().catch(() => null)
        if (isSupportedHevcScaleDepth(config?.description)) scaleFormat = 'uhd-hevc'
      }
    }
    const parallelKeys: SourceMetadata['parallelKeys'] =
      collectKeys && ((codec === 'avc' && !source.hasAlpha) || codec === 'prores')
        ? { codec, times: new Set() }
        : undefined
    const overviewDecodeCosts = collectOverview ? new Map<number, number>() : undefined
    const proResPacketSizes =
      collectOverview && parallelKeys?.codec === 'prores' ? new Map<number, number>() : undefined
    let decodeCost = Infinity

    for await (const packet of packetSink.packets(undefined, undefined, { metadataOnly: true })) {
      assertNotCancelled(jobId)
      hasDeltaFrames ||= packet.type === 'delta'
      if (packet.type === 'key') parallelKeys?.times.add(packet.timestamp)
      proResPacketSizes?.set(packet.timestamp, packet.byteLength)
      if (overviewDecodeCosts) {
        decodeCost = packet.type === 'key' ? 0 : decodeCost + 1
        if (Number.isFinite(decodeCost)) overviewDecodeCosts.set(packet.timestamp, decodeCost)
      }
      packets.push({ timestamp: packet.timestamp, duration: packet.duration })
    }

    packets.sort((a, b) => a.timestamp - b.timestamp)
    return {
      parallelKeys: codec === 'prores' && hasDeltaFrames ? undefined : parallelKeys,
      proResPacketSizes,
      scaleFormat,
      overviewDecodeCosts,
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
  collectOverview: boolean,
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
      result.set(source.id, await readSourceMetadata(source, jobId, collectKeys, collectOverview))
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
  metadataA: Pick<SourceMetadata, 'displayWidth' | 'displayHeight'>,
  metadataB: Pick<SourceMetadata, 'displayWidth' | 'displayHeight'>,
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

function supportsAcceleratedDrawing(): boolean {
  try {
    // 大きな性能低下を検出したブラウザーでは WebGL コンテキストが作られない。
    // 2D 描画や動画デコーダーの実装を直接示す値ではない。
    const gl = new OffscreenCanvas(1, 1).getContext('webgl2', {
      failIfMajorPerformanceCaveat: true,
    })
    const release = gl?.getExtension('WEBGL_lose_context')
    if (!release || !gl) return false
    const available = !gl.isContextLost()
    release.loseContext()
    return available
  } catch {
    return false
  }
}

function hasAlignedPresentation(
  clipA: TimelineClip,
  clipB: TimelineClip,
  framesA: FrameTiming[],
  framesB: FrameTiming[],
): boolean {
  return (
    clipA.startTime === clipB.startTime &&
    clipA.inPoint === clipB.inPoint &&
    clipA.outPoint === clipB.outPoint &&
    (clipA.speed || 1) === (clipB.speed || 1) &&
    framesA.length === framesB.length &&
    framesA.every(
      (frame, index) =>
        frame.timestamp === framesB[index].timestamp && frame.duration === framesB[index].duration,
    )
  )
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
  overview?: { limit: AbortSignal; a: number[]; b: number[]; software: boolean },
): Promise<PairWorkspace> {
  const overviewLimit = overview?.limit
  const size = getComparisonSize(metadataA, metadataB, request.resolution)
  const readback = request.readback ?? 'packed'
  const openedA = await openVideoInput(sourceA, overviewLimit)
  const disposeA = () => openedA.input.dispose()
  overviewLimit?.addEventListener('abort', disposeA, { once: true })
  let openedB: OpenVideoInput
  try {
    openedB = await openVideoInput(sourceB, overviewLimit)
  } catch (error) {
    disposeA()
    throw error
  } finally {
    overviewLimit?.removeEventListener('abort', disposeA)
  }

  try {
    const batchSize = Math.min(
      request.readbackBatchSize ?? 1,
      Math.floor(MAX_BATCH_PIXELS_PER_SOURCE / (size.width * size.height)),
      Math.floor(MAX_BATCH_HEIGHT / (size.height * 2)),
    )
    const batched =
      request.resolution === 'standard' &&
      batchSize > 1 &&
      !clipA.reverse &&
      !clipB.reverse &&
      !sourceA.hasAlpha &&
      !sourceB.hasAlpha
        ? new OffscreenCanvas(size.width, size.height * 2 * batchSize).getContext('2d', {
            alpha: false,
            willReadFrequently: request.frequentReadback,
          })
        : null
    const scaleFormat = metadataA.scaleFormat
    const canScale =
      request.separateScale &&
      request.resolution === 'standard' &&
      !clipA.reverse &&
      !clipB.reverse &&
      scaleFormat &&
      scaleFormat === metadataB.scaleFormat &&
      metadataA.orderedRead &&
      metadataB.orderedRead
    const packedReadback =
      canScale &&
      readback === 'packed' &&
      (scaleFormat === 'uhd-avc'
        ? aligned
        : hasAlignedPresentation(clipA, clipB, metadataA.frames, metadataB.frames))
    const scale = canScale
      ? createTimelineDiffScaler(
          metadataA.displayWidth,
          size.height,
          request.frequentReadback,
          profile,
          Boolean(packedReadback),
          batched,
          overview?.software,
        )
      : null
    const packed = scale?.packed ?? null
    const pair: PairWorkspace = {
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
        overview?.a,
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
        overview?.b,
      ),
      readback: packed || (aligned && scale && readback === 'paired') ? readback : 'individual',
      packed,
      batched,
      batchContextLost: false,
      setPackedOffset: packed ? scale?.setPackedOffset : undefined,
      width: size.width,
      height: size.height,
    }
    batched?.canvas.addEventListener(
      'contextlost',
      () => {
        pair.batchContextLost = true
      },
      { once: true },
    )
    return pair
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
  scale: ReturnType<typeof createTimelineDiffScaler>,
  y: number,
  profile?: TimelineDiffProfile,
  sparse?: number[],
): FrameReader {
  const sink = new CanvasSink(track, { ...size, fit: 'contain', alpha: hasAlpha, poolSize: 1 })
  const reader = scale ? scale(track, sink, y) : sink
  const sequentialEnd = orderedRead && !clip.reverse && !sparse ? clip.outPoint : undefined
  return {
    input,
    track,
    pixels: createTimelineFrameReader(
      reader,
      sequentialEnd,
      profile,
      sparse && reader.canvasesAtTimestamps(sparse),
    ),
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
  { a, b, width, height, readback, packed, setPackedOffset }: PairWorkspace,
  frameA: FrameRequest,
  frameB: FrameRequest,
  profile?: TimelineDiffProfile,
) {
  setPackedOffset?.(0)
  if (readback === 'individual') {
    return settlePair(a.pixels.read(frameA), b.pixels.read(frameB))
  }

  const [leftFrame, rightFrame] = await settlePair(
    a.pixels.prepare(frameA),
    b.pixels.prepare(frameB),
  )
  const packedA = packed !== null && leftFrame.canvas === packed.canvas
  const packedB = packed !== null && rightFrame.canvas === packed.canvas
  if (packed && (packedA || packedB) && packed.isContextLost()) {
    return readUnscaledPair({ a, b }, frameA, frameB)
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

// canvasの再利用や解放に進む前に、失敗した場合も両側の取得終了を待つ。
async function settlePair<T>(a: Promise<T>, b: Promise<T>) {
  const [left, right] = await Promise.allSettled([a, b])
  if (left.status === 'rejected') throw left.reason
  if (right.status === 'rejected') throw right.reason
  return [left.value, right.value] as const
}

function readUnscaledPair(
  { a, b }: Pick<PairWorkspace, 'a' | 'b'>,
  frameA: FrameRequest,
  frameB: FrameRequest,
) {
  return settlePair(a.pixels.readUnscaled(frameA), b.pixels.readUnscaled(frameB))
}

async function drawBatchPair(
  pair: PairWorkspace,
  surface: OffscreenCanvasRenderingContext2D,
  frameA: FrameRequest,
  frameB: FrameRequest,
  y: number,
) {
  const { a, b, width, height, packed } = pair
  pair.setPackedOffset?.(y)
  const prepared = await settlePair(a.pixels.prepare(frameA), b.pixels.prepare(frameB))
  const frames =
    packed?.isContextLost() && prepared.some((frame) => frame.canvas === packed.canvas)
      ? (await readUnscaledPair(pair, frameA, frameB)).map((pixels) => ({ pixels }))
      : prepared
  for (const [side, frame] of frames.entries()) {
    const destinationY = y + side * height
    if (frame.pixels) {
      surface.putImageData(new ImageData(frame.pixels.data, width, height), 0, destinationY)
    } else if ('canvas' in frame && frame.canvas !== surface.canvas) {
      surface.drawImage(frame.canvas, 0, destinationY)
    }
  }
}

async function readRequestedThumbnails({ input, sampleTimes }: TimelineDiffThumbnailRequest) {
  const sources = new Map(input.sources.map((source) => [source.id, source]))
  for (const sampleTime of sampleTimes) {
    let thumbnail: TimelineDiffThumbnail | null = null
    const clipA = findActiveClip(input.clipsA, sampleTime)
    const clipB = findActiveClip(input.clipsB, sampleTime)
    const sourceA = clipA && sources.get(clipA.mediaId)
    const sourceB = clipB && sources.get(clipB.mediaId)
    const timeA = clipA && calculateMediaTime(sampleTime, clipA)
    const timeB = clipB && calculateMediaTime(sampleTime, clipB)
    if (clipA && clipB && sourceA && sourceB && timeA !== null && timeB !== null) {
      const inputs: Input[] = []
      try {
        const a = await openVideoInput(sourceA)
        inputs.push(a.input)
        const b = await openVideoInput(sourceB)
        inputs.push(b.input)
        const [aw, ah, bw, bh] = await Promise.all([
          a.track.getDisplayWidth(),
          a.track.getDisplayHeight(),
          b.track.getDisplayWidth(),
          b.track.getDisplayHeight(),
        ])
        const size = getComparisonSize(
          { displayWidth: aw, displayHeight: ah },
          { displayWidth: bw, displayHeight: bh },
          input.resolution,
        )
        const readPixels = async (video: OpenVideoInput, time: number, alpha: boolean) => {
          const sink = new CanvasSink(video.track, { ...size, fit: 'contain', alpha, poolSize: 1 })
          const frame = await sink.getCanvas(time)
          if (!frame) return
          const context = frame.canvas.getContext('2d')
          if (context && 'getImageData' in context) {
            return context.getImageData(0, 0, size.width, size.height).data
          }
        }
        // 解析済み区間の中点にある提示フレームだけを取得する。
        const [pixelsA, pixelsB] = await settlePair(
          readPixels(a, timeA, sourceA.hasAlpha),
          readPixels(b, timeB, sourceB.hasAlpha),
        )
        if (pixelsA && pixelsB) {
          thumbnail = await encodeTimelineDiffThumbnail(
            sampleTime,
            sampleTimelineDiffThumbnail(
              pixelsA,
              pixelsB,
              size,
              input.colorThreshold,
              !sourceA.hasAlpha && !sourceB.hasAlpha,
            ),
          )
        }
      } catch {
        // 一覧の移動操作は、画像を取得できなくても使える。
      } finally {
        for (const opened of inputs) opened.dispose()
      }
    }
    self.postMessage({ sampleTime, thumbnail })
  }
  self.close()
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
    for (const tail of tails.splice(0)) tail.stop()
  }
  const sources = new Map(request.sources.map((source) => [source.id, source]))
  const mediaIds = new Set([...request.clipsA, ...request.clipsB].map((clip) => clip.mediaId))
  let workspace: PairWorkspace | null = null
  const resume = message.type === 'analyze' ? message.resume : undefined
  const useOverview = message.type === 'analyze' && !resume && request.overview !== false
  let overviewMs: number | undefined
  let backgroundOverview: Promise<number | undefined> | undefined
  const stopOverview = new AbortController()
  let resumable = !!resume
  let tailFrames = 0
  let priorityStartIndex: number | undefined
  let reusedFrames = 0
  let fallback: { reason: string; index: number } | undefined
  let processedFrames = 0
  let totalFrames = 0
  let finished: Uint8Array
  let eventTimes: number[] = []
  let batch: TimelineDiffFrameScore[] = []
  let lastProgressAt = Date.now()
  let batchStart = 0
  let outcome: Extract<TimelineDiffWorkerResponse, { type: 'finished' }>

  let previousCompared: TimelineDiffFrameScore | undefined
  let runStart = 0
  let peakRate = 0
  const pendingThumbnails = new Map<
    number,
    { index: number; pixels: ReturnType<typeof sampleTimelineDiffThumbnail> }
  >()
  const shouldFlushProgress = (pendingFrames = 0) =>
    batch.length + pendingFrames >= 1024 ||
    pendingThumbnails.size >= 12 ||
    Date.now() - lastProgressAt >= 500

  const flushProgress = async () => {
    if (batch.length === 0) return
    const entries: TimelineDiffThumbnail[] = []
    for (const [key, candidate] of pendingThumbnails) {
      const frame = batch[candidate.index - batchStart]
      if (!frame) continue
      pendingThumbnails.delete(key)
      const thumbnail = await encodeTimelineDiffThumbnail(frame.sampleTime, candidate.pixels)
      if (thumbnail) entries.push(thumbnail)
    }
    post({
      type: 'progress',
      jobId,
      totalFrames,
      range: {
        startIndex: batchStart,
        frames: batch,
        ...(entries.length && { thumbnails: { colorThreshold: request.colorThreshold, entries } }),
      },
    })
    batch = []
    lastProgressAt = Date.now()
  }

  const pending: PendingPair[] = []

  function compareScore(
    index: number,
    pair: PairWorkspace,
    a: Uint8ClampedArray,
    b: Uint8ClampedArray,
    opaque: boolean,
    overview = false,
  ) {
    const start = profile && !overview ? performance.now() : 0
    const histogram = calculateTimelineDiffHistogram(a, b, opaque)
    if (profile && !overview) profile.compareMs += performance.now() - start
    const score = makeScore(
      eventTimes[index],
      eventTimes[index + 1],
      pair.clipA,
      pair.clipB,
      'compared',
      undefined,
      timelineDiffHistogramRate(histogram, request.colorThreshold),
    )
    score.histogram = histogram
    if (overview) return score
    const threshold = request.thumbnailAreaThreshold
    if (threshold !== undefined) {
      const rate = score.differenceRate ?? 0
      if (rate > 0 && rate >= threshold) {
        if (
          !previousCompared ||
          Math.abs(previousCompared.endTime - score.startTime) > 1e-7 ||
          previousCompared.clipAId !== score.clipAId ||
          previousCompared.clipBId !== score.clipBId
        ) {
          runStart = index
          peakRate = 0
        }
        if (rate > peakRate) {
          peakRate = rate
          try {
            pendingThumbnails.set(runStart, {
              index,
              pixels: sampleTimelineDiffThumbnail(a, b, pair, request.colorThreshold, opaque),
            })
          } catch {
            // 画像用の領域を確保できなくても、解析済みの差分率は返す。
          }
        }
        previousCompared = score
      } else {
        previousCompared = undefined
      }
    }
    return score
  }

  async function appendScore(index: number, score: TimelineDiffFrameScore) {
    if (message.type === 'tail' && score.status !== 'compared') {
      throw new Error(score.reason ?? 'Parallel frame comparison failed')
    }
    if (index !== batchStart + batch.length) await flushProgress()
    if (batch.length === 0) batchStart = index
    batch.push(score)
    finished[index] = 1
    processedFrames++
  }

  async function flushPending() {
    if (!workspace?.batched || pending.length === 0) return
    assertNotCancelled(jobId)
    const pair = workspace
    const { batched, width, height } = workspace
    const start = profile ? performance.now() : 0
    let data: Uint8ClampedArray<ArrayBuffer>
    try {
      if (pair.batchContextLost || batched.isContextLost()) {
        throw new Error('Batch readback canvas was lost')
      }
      data = batched.getImageData(0, 0, width, height * 2 * pending.length).data
      if (pair.batchContextLost) throw new Error('Batch readback canvas was lost')
    } catch {
      // 共有面を失った場合は、保留した分だけ時刻指定の取得でやり直す。
      pair.batched = null
      if (tails.length) {
        fallback = { reason: 'parent-error', index: pending[0].index }
        stopTails()
      }
      for (const { index, a, b } of pending.splice(0)) {
        assertNotCancelled(jobId)
        try {
          const [left, right] = await readUnscaledPair(pair, a, b)
          assertNotCancelled(jobId)
          await appendScore(
            index,
            compareScore(index, pair, left.data, right.data, left.opaque && right.opaque),
          )
        } catch (error) {
          assertNotCancelled(jobId)
          await appendScore(
            index,
            makeScore(
              eventTimes[index],
              eventTimes[index + 1],
              pair.clipA,
              pair.clipB,
              'error',
              error instanceof Error ? error.message : 'Frame comparison failed',
            ),
          )
        }
      }
      return
    }
    if (profile) {
      profile.readbackMs += performance.now() - start
      profile.readbacks++
    }
    const area = width * height * 4
    for (const [slot, { index, a, b }] of pending.splice(0).entries()) {
      const offset = slot * area * 2
      const left = data.subarray(offset, offset + area)
      const right = data.subarray(offset + area, offset + area * 2)
      await appendScore(index, compareScore(index, pair, left, right, true))
      pair.a.pixels.remember(a.timing, left, true)
      pair.b.pixels.remember(b.timing, right, true)
    }
  }

  const disposeWorkspace = async () => {
    if (pending.length) await flushPending()
    if (!workspace) return
    const { a, b } = workspace
    workspace = null
    a.input.dispose()
    b.input.dispose()
    await Promise.allSettled([a.pixels.close(), b.pixels.close()])
  }

  async function runOverview(
    metadata: Map<string, SourceMetadata>,
    aligned: boolean,
    background?: 'avc' | 'prores',
    splitIndex = 0,
  ) {
    const started = performance.now()
    const budget = timelineDiffOverviewBudgetMs(request.duration)
    const limit = AbortSignal.any([
      signal,
      background ? stopOverview.signal : AbortSignal.timeout(budget),
    ])
    let pair: PairWorkspace | null = null
    const shouldStop = () => {
      const now = performance.now()
      return (
        limit.aborted || (!background && (now - started >= budget || playing || now < previewUntil))
      )
    }
    const dispose = () => {
      if (!pair) return
      void Promise.allSettled([pair.a.pixels.close(), pair.b.pixels.close()])
      pair.a.input.dispose()
      pair.b.input.dispose()
      pair = null
    }
    async function compareSamples() {
      const candidates = selectTimelineDiffOverview(
        request.clipsA,
        request.clipsB,
        metadata,
        eventTimes,
        background,
        splitIndex,
      )
      const avc =
        background === 'avc' ? createAvcOverviewControl(totalFrames, started + budget) : null
      let software = false
      for (const [position, { index, clipA, clipB, a, b, cost }] of candidates.entries()) {
        while (background && !limit.aborted && (playing || performance.now() < previewUntil)) {
          dispose()
          await new Promise<void>((resolve) => setTimeout(resolve, 80))
          avc?.resume(performance.now(), processedFrames + tailFrames)
        }
        if (shouldStop()) break
        if (
          background &&
          finished[index] &&
          candidates.slice(position).every((point) => finished[point.index])
        )
          break
        if (avc) {
          const mode = avc.mode(performance.now(), processedFrames + tailFrames, cost)
          if (mode === 'stop') break
          const preferSoftware = mode === 'software'
          if (software !== preferSoftware) {
            dispose()
            software = preferSoftware
          }
        }
        if (pair?.clipA !== clipA || pair.clipB !== clipB) {
          dispose()
          // 同じ素材の組を続けて読む間はデコーダーを再利用する。
          const times = { limit, a: [a.time], b: [b.time], software }
          for (let i = position + 1; i < candidates.length; i++) {
            const next = candidates[i]
            if (next.clipA !== clipA || next.clipB !== clipB) break
            if (next.a.timing !== candidates[i - 1].a.timing) times.a.push(next.a.time)
            if (next.b.timing !== candidates[i - 1].b.timing) times.b.push(next.b.time)
          }
          pair = await createPairWorkspace(
            clipA,
            clipB,
            sources.get(clipA.mediaId)!,
            sources.get(clipB.mediaId)!,
            metadata.get(clipA.mediaId)!,
            metadata.get(clipB.mediaId)!,
            { ...request, readbackBatchSize: 1 },
            aligned,
            undefined,
            times,
          )
          if (shouldStop()) break
        }
        const [left, right] = await readPair(pair, a, b)
        if (shouldStop()) break
        if (finished[index]) continue
        const opaque = left.opaque && right.opaque
        const frame = compareScore(index, pair, left.data, right.data, opaque, true)
        const { colorThreshold, thumbnailAreaThreshold } = request
        const rate = frame.differenceRate ?? 0
        let thumbnails: TimelineDiffRange['thumbnails']
        if (
          background &&
          thumbnailAreaThreshold !== undefined &&
          rate > 0 &&
          rate >= thumbnailAreaThreshold
        ) {
          try {
            const pixels = sampleTimelineDiffThumbnail(
              left.data,
              right.data,
              pair,
              colorThreshold,
              opaque,
            )
            const thumbnail = await encodeTimelineDiffThumbnail(frame.sampleTime, pixels)
            if (thumbnail) thumbnails = { colorThreshold, entries: [thumbnail] }
          } catch {
            // 画像を作れない場合も、時刻と差分率を候補として返す。
          }
        }
        if (!shouldStop() && !finished[index]) {
          post({ type: 'overview', jobId, index, frame, thumbnails })
        }
      }
    }
    await new Promise<void>((resolve) => {
      const stop = () => resolve()
      limit.addEventListener('abort', stop, { once: true })
      void compareSamples()
        .catch(() => {
          // 概観の取得に失敗しても、既存の全フレーム解析で確認する。
        })
        .finally(() => {
          limit.removeEventListener('abort', stop)
          stop()
        })
    })
    dispose()
    return performance.now() - started
  }

  try {
    if (typeof OffscreenCanvas === 'undefined') {
      throw new UnsupportedMediaError('OffscreenCanvas is not supported in this browser')
    }
    if (request.clipsA.length === 0 || request.clipsB.length === 0) {
      throw new UnsupportedMediaError('Add video clips to both A and B tracks before analysis')
    }

    // 後半 Worker へも同じ組数を渡し、判定のためのコンテキストを増やさない。
    request.readbackBatchSize ??=
      !request.readback &&
      request.resolution === 'standard' &&
      request.sources.every((source) => source.type === 'video' && !source.hasAlpha) &&
      request.clipsA.every((clip) => !clip.reverse) &&
      request.clipsB.every((clip) => !clip.reverse) &&
      supportsAcceleratedDrawing()
        ? GPU_READBACK_BATCH_SIZE
        : 1

    const metadataStart = profile ? performance.now() : 0
    const scanList = [...mediaIds]
      .map((id) => sources.get(id))
      .filter((source): source is TimelineDiffSource => source !== undefined)
    const metadataByMediaId =
      message.type === 'tail'
        ? message.metadata
        : await scanSources(scanList, jobId, request.resolution === 'standard', useOverview)
    eventTimes =
      message.type === 'tail'
        ? message.eventTimes
        : collectTimelineDiffEventTimes(
            request.duration,
            request.clipsA,
            request.clipsB,
            new Map([...metadataByMediaId].map(([id, metadata]) => [id, metadata.frames])),
          )
    totalFrames = Math.max(0, eventTimes.length - 1)

    if (resume && !matchesResumePoint(resume, eventTimes)) {
      throw new StaleResumeError('The frame timing changed. Run a new analysis.')
    }
    // 再開時の保存分と、両 Worker の確定分を概観や再走査の対象から外す。
    finished = new Uint8Array(totalFrames)
    for (const { startIndex, intervals } of resume?.ranges ?? []) {
      finished.fill(1, startIndex, startIndex + intervals.length)
      reusedFrames += intervals.length
    }
    const firstIndex =
      message.type === 'tail' ? message.startIndex : Math.max(0, finished.indexOf(0))
    const plan =
      message.type === 'analyze'
        ? planTimelineDiff(request, metadataByMediaId, eventTimes, firstIndex)
        : null
    resumable = plan !== null
    if (resume && !resumable) {
      throw new StaleResumeError('The frame timing changed. Run a new analysis.')
    }
    const endIndex = message.type === 'tail' ? (message.endIndex ?? totalFrames) : totalFrames
    if (profile) profile.metadataMs = performance.now() - metadataStart
    const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
    const canUseTwoWorkers =
      navigator.hardwareConcurrency >= 4 && (memory === undefined || memory > 4)
    if (useOverview && totalFrames > 0) {
      const a = metadataByMediaId.get(request.clipsA[0].mediaId)
      const b = metadataByMediaId.get(request.clipsB[0].mediaId)
      const codec = canUseTwoWorkers && plan?.split != null ? a?.parallelKeys?.codec : undefined
      const background =
        codec === 'prores' ||
        (codec === 'avc' &&
          request.duration >= 60 &&
          navigator.hardwareConcurrency >= 8 &&
          !request.readback &&
          request.separateScale &&
          (a?.scaleFormat === 'uhd-avc' || a?.scaleFormat === 'dci-avc') &&
          a.scaleFormat === b?.scaleFormat)
          ? codec
          : undefined
      const overview = runOverview(
        metadataByMediaId,
        plan !== null,
        background,
        plan?.split ?? 0,
      ).catch(() => undefined)
      if (background) {
        backgroundOverview = overview
        // 復号器が混雑する前に、従来と同じ最長1秒だけ共通キーを先に調べる。
        if (background === 'avc') {
          await Promise.race([
            overview,
            new Promise<void>((resolve) =>
              setTimeout(resolve, timelineDiffOverviewBudgetMs(request.duration)),
            ),
          ])
        }
      } else overviewMs = await overview
      for (const metadata of metadataByMediaId.values()) {
        delete metadata.overviewDecodeCosts
        delete metadata.proResPacketSizes
      }
      assertNotCancelled(jobId)
    }
    let split = plan?.split ?? null
    const secondSplit = resume ? undefined : plan?.secondSplit
    const resumedTailStart = split !== null && firstIndex < split && Boolean(finished[split])
    if (split !== null && resumedTailStart) {
      // 保存済み範囲の直後に共通キーがある場合は、そこから後半を分担する。
      const next = finished.indexOf(0, split)
      split = null
      if (next !== -1 && request.duration - eventTimes[next] >= 10) {
        const a = metadataByMediaId.get(request.clipsA[0].mediaId)?.parallelKeys?.times
        const b = metadataByMediaId.get(request.clipsB[0].mediaId)?.parallelKeys?.times
        for (let index = next; index < totalFrames && !finished[index]; index++) {
          if (eventTimes[index] - eventTimes[next] > 1) break
          if (a?.has(eventTimes[index]) && b?.has(eventTimes[index])) {
            split = index
            break
          }
        }
      }
    }
    const canSplit =
      split !== null &&
      firstIndex < split &&
      canUseTwoWorkers &&
      (secondSplit === undefined || navigator.hardwareConcurrency >= 6)
    const canPrioritize =
      plan !== null &&
      request.parallel &&
      !request.diagnosticThreeWay &&
      request.duration >= 10 &&
      canUseTwoWorkers
    const balancedSplit = canSplit ? split : null
    if (message.type === 'analyze' && request.parallel && !canSplit) {
      fallback = {
        reason: split === null ? 'ineligible' : firstIndex >= split ? 'past-split' : 'device',
        index: firstIndex,
      }
    }
    forwardPreview = (active, seeking) =>
      tails.forEach((tail) => tail.previewActivity(active, seeking))

    function launchTail(startIndex: number, endIndex: number, part: number, verifyKeyAt?: number) {
      tails.push(
        startTimelineDiffTail(
          {
            type: 'tail',
            jobId,
            input: request,
            metadata: metadataByMediaId,
            eventTimes,
            startIndex,
            endIndex,
            verifyKeyAt,
          },
          signal,
          (range) => {
            finished.fill(1, range.startIndex, range.startIndex + range.frames.length)
            tailFrames += range.frames.length
            post({ type: 'progress', jobId, range, totalFrames, worker: part + 1 })
          },
        ),
      )
      if (playing) tails.at(-1)?.previewActivity(true)
    }

    let handledPriority: TimelineDiffPriority | undefined
    let lastPriorityRange: { keyTime: number; endIndex: number } | undefined
    function assignTail(
      range: { startIndex: number; endIndex: number; keyTime: number },
      index: number,
    ) {
      const child = tails[0]
      if (child?.profile) childProfiles.push(...child.profile)
      stopTails()
      try {
        launchTail(range.startIndex, range.endIndex, 0, range.keyTime)
        split = range.startIndex
        fallback = undefined
        return true
      } catch {
        fallback = { reason: 'startup', index }
        return false
      }
    }

    function resumeBalancedWork(index: number) {
      if (
        !lastPriorityRange ||
        !tails[0]?.completed ||
        balancedSplit === null ||
        balancedSplit <= index ||
        finished[balancedSplit]
      )
        return
      // 優先区間を確定した子Workerの枠を、中央付近の未解析区間に回す。
      const covered = finished.indexOf(1, balancedSplit)
      const a = metadataByMediaId.get(request.clipsA[0].mediaId)!
      assignTail(
        {
          startIndex: balancedSplit,
          endIndex: covered < 0 ? endIndex : covered,
          keyTime: a.frames[balancedSplit].timestamp,
        },
        index,
      )
      lastPriorityRange = undefined
    }

    function prioritize(index: number) {
      if (!canPrioritize || !priority || priority === handledPriority) return false
      handledPriority = priority
      if (tails.some((tail) => tail.failure)) return false
      if (fallback && fallback.reason !== 'ineligible' && fallback.reason !== 'past-split') {
        return false
      }
      const range = findTimelineDiffPriorityRange(
        priority,
        request,
        metadataByMediaId,
        eventTimes,
        finished,
        index,
      )
      if (!range) return false
      if (
        tails.length &&
        lastPriorityRange?.keyTime === range.keyTime &&
        lastPriorityRange.endIndex === range.endIndex
      )
        return false
      if (!assignTail(range, index)) return false
      lastPriorityRange = range
      priorityStartIndex = range.startIndex
      return true
    }

    if (canPrioritize) notifyPriority = () => tails.forEach((tail) => tail.notifyPriority())
    const yieldToPreview = () =>
      playing ? request.previewPriority === 'avc' : performance.now() < previewUntil
    for (let index = firstIndex; index < endIndex; index++) {
      // ProRes は再生中も少しずつ進める。4K H.264 はプレビューと復号器を取り合うため、停止後に再開する。
      if (playing && request.previewPriority !== 'avc') {
        if (pending.length) await flushPending()
        await new Promise<void>((resolve) => setTimeout(resolve, 80))
      }
      if (yieldToPreview()) {
        await disposeWorkspace()
        while (yieldToPreview()) {
          assertNotCancelled(jobId)
          await new Promise<void>((resolve) => setTimeout(resolve, 80))
        }
      }
      assertNotCancelled(jobId)
      if (index !== firstIndex && !prioritize(index)) resumeBalancedWork(index)
      if (tails.length && index === split) {
        await disposeWorkspace()
        await flushProgress()
        const waitStart = profile ? performance.now() : 0
        const settled = await Promise.all(
          tails.map((tail) => tail.wait(() => !canPrioritize || priority === handledPriority)),
        )
        if (profile) profile.tailWaitMs += performance.now() - waitStart
        assertNotCancelled(jobId)
        if (settled.includes(false)) {
          index--
          continue
        }
        for (const tail of tails) {
          if (tail.profile) childProfiles.push(...tail.profile)
          if (!fallback && tail.failure) fallback = { reason: tail.failure, index: tail.received }
        }
        stopTails()
      }
      if (finished[index]) {
        await disposeWorkspace()
        await flushProgress()
        const next = finished.indexOf(0, index)
        const limit = tails.length && split !== null && index < split ? split : endIndex
        index = (next === -1 ? limit : Math.min(next, limit)) - 1
        continue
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
              if (
                message.type === 'tail' &&
                message.verifyKeyAt !== undefined &&
                !(await canStartTail(workspace, message.verifyKeyAt))
              ) {
                throw new Error('Priority keyframe could not be verified')
              }
            }

            assertNotCancelled(jobId)
            // poolSize が1のため、両側を読み終えるまで反復を進めない。
            const frameStart = profile ? performance.now() : 0
            if (workspace.batched && index !== firstIndex) {
              const previous = pending.at(-1)
              if (previous?.a.timing === frameA.timing || previous?.b.timing === frameB.timing) {
                await flushPending()
              }
            }
            const { batched, height } = workspace
            if (batched && index !== firstIndex) {
              const y = pending.length * height * 2
              await drawBatchPair(workspace, batched, frameA, frameB, y)
              assertNotCancelled(jobId)
              if (profile) profile.frameWaitMs += performance.now() - frameStart
              pending.push({ index, a: frameA, b: frameB })
              if (y + height * 2 === batched.canvas.height || shouldFlushProgress(pending.length)) {
                await flushPending()
                if (shouldFlushProgress()) await flushProgress()
              }
              // 描画済みのフレームが連続して即時に返っても、中止を受け取る機会を設ける。
              const yieldEvery = Math.min(16, batched.canvas.height / (height * 2))
              if ((index + 1) % yieldEvery === 0) {
                await new Promise<void>((resolve) => setTimeout(resolve, 0))
              }
              continue
            }
            const [resultA, resultB] = await readPair(workspace, frameA, frameB, profile)
            if (profile) profile.frameWaitMs += performance.now() - frameStart
            assertNotCancelled(jobId)
            score = compareScore(
              index,
              workspace,
              resultA.data,
              resultB.data,
              resultA.opaque && resultB.opaque,
            )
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

      if (pending.length) await flushPending()
      if (tails.length && score.status !== 'compared') {
        // 並列時の資源不足と素材固有の失敗を区別するため、単独で同じ区間を再試行する。
        fallback = { reason: 'parent-error', index }
        stopTails()
        index--
        continue
      }
      await appendScore(index, score)
      if (index === firstIndex && message.type === 'tail' && message.verifyKeyAt !== undefined) {
        await flushProgress()
      }
      if (index === firstIndex && (canSplit || canPrioritize) && score.status !== 'compared') {
        fallback = { reason: 'first-frame', index }
      }
      if (index === firstIndex && score.status === 'compared' && prioritize(index)) {
        await flushProgress()
        continue
      }
      if (
        index === firstIndex &&
        canSplit &&
        split !== null &&
        workspace &&
        metadataA &&
        score.status === 'compared'
      ) {
        await flushProgress()
        try {
          const starts = secondSplit === undefined ? [split] : [split, secondSplit]
          const pair = workspace
          const valid = await Promise.all(
            starts.map((start) =>
              canStartTail(
                pair,
                metadataA.frames[start].timestamp,
                secondSplit !== undefined || resumedTailStart,
              ),
            ),
          )
          assertNotCancelled(jobId)
          if (valid.every(Boolean)) {
            for (const [part, startIndex] of starts.entries()) {
              const covered = finished.indexOf(1, startIndex)
              const tailEnd = Math.min(
                starts[part + 1] ?? endIndex,
                covered < 0 ? endIndex : covered,
              )
              launchTail(startIndex, tailEnd, part)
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
      if (shouldFlushProgress()) await flushProgress()
      if (index % 16 === 15) await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }

    if (pending.length) await flushPending()
    outcome = {
      type: 'finished',
      jobId,
      status: 'complete',
      overviewMs,
      splitIndex: split ?? undefined,
      priorityStartIndex,
      secondSplitIndex: secondSplit,
      tailFrames,
      reusedFrames,
      profile: profile ? [profile, ...childProfiles] : undefined,
      fallback,
      message: `Compared ${processedFrames + tailFrames + reusedFrames} timeline intervals. Unavailable intervals remain marked in the lane.`,
    }
  } catch (error) {
    if (error instanceof CancelledAnalysisError || isCancelled(jobId)) {
      await flushProgress()
      await Promise.all(tails.map((tail) => tail.wait()))
      outcome = {
        type: 'finished',
        jobId,
        status: 'partial',
        resumable,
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
    stopOverview.abort()
    forwardPreview = undefined
    notifyPriority = undefined
    stopTails()
    pending.length = 0
    await disposeWorkspace()
    jobs.delete(jobId)
  }
  await flushProgress()
  if (backgroundOverview) outcome.overviewMs = await backgroundOverview
  post(outcome)
  self.close()
}
