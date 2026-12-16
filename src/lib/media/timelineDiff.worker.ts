import { ALL_FORMATS, BlobSource, CanvasSink, EncodedPacketSink, Input } from 'mediabunny'

import type { MediaType, TimelineClip } from '../../types'
import { ensureProResDecoder } from './prores'
import { calculateMediaTime, findActiveClip } from './timeline'
import {
  calculatePixelDifferenceRate,
  collectTimelineDiffEventTimes,
  findFrameAtMediaTime,
  type FrameTiming,
  type TimelineDiffFrameScore,
} from './timelineDiff'

interface TimelineDiffSource {
  id: string
  type: MediaType
  file: File
  hasAlpha: boolean
}

interface TimelineDiffRequest {
  duration: number
  clipsA: TimelineClip[]
  clipsB: TimelineClip[]
  sources: TimelineDiffSource[]
  colorThreshold: number
  resolution: 'standard' | 'detailed'
}

type WorkerRequest =
  | { type: 'analyze'; jobId: string; input: TimelineDiffRequest }
  | { type: 'cancel'; jobId: string }

type WorkerResponse =
  | {
      type: 'progress'
      jobId: string
      completedFrames: number
      totalFrames: number
      frames: TimelineDiffFrameScore[]
    }
  | {
      type: 'finished'
      jobId: string
      status: 'complete' | 'partial' | 'unsupported' | 'error'
      message?: string
    }

interface SourceMetadata {
  frames: FrameTiming[]
  displayWidth: number
  displayHeight: number
  orderedRead: boolean
  unsupportedReason?: string
}

interface OpenVideoInput {
  input: Input
  track: NonNullable<Awaited<ReturnType<Input['getPrimaryVideoTrack']>>>
}

interface PairWorkspace {
  clipA: TimelineClip
  clipB: TimelineClip
  a: FrameReader
  b: FrameReader
  orderedUntil: number
  width: number
  height: number
}

interface FrameReader {
  input: Input
  sink: CanvasSink
  orderedRead: boolean
  sequence?: ReturnType<CanvasSink['canvasesAtTimestamps']>
  last?: { timing: FrameTiming; canvas: HTMLCanvasElement | OffscreenCanvas }
}

interface FrameRequest {
  time: number
  timing: FrameTiming
}

// 区間の切替や取消に備え、デコーダーに渡す時刻列を小分けにする。
const ORDERED_BATCH_INTERVALS = 256
// 先読みで保持するデコード画像の大きさは、今回の検証範囲である4Kまでに抑える。
const MAX_ORDERED_DECODE_PIXELS = 4096 * 2160

class UnsupportedMediaError extends Error {}
class CancelledAnalysisError extends Error {}

const cancelledJobs = new Set<string>()

self.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const message = event.data
  if (message.type === 'cancel') {
    cancelledJobs.add(message.jobId)
    return
  }
  void analyze(message.jobId, message.input)
})

function isCancelled(jobId: string): boolean {
  return cancelledJobs.has(jobId)
}

function assertNotCancelled(jobId: string): void {
  if (isCancelled(jobId)) throw new CancelledAnalysisError('Analysis cancelled')
}

function post(message: WorkerResponse): void {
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
  packets.sort((a, b) => a.timestamp - b.timestamp)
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

    for await (const packet of packetSink.packets(undefined, undefined, { metadataOnly: true })) {
      assertNotCancelled(jobId)
      hasDeltaFrames ||= packet.type === 'delta'
      packets.push({ timestamp: packet.timestamp, duration: packet.duration })
    }

    return {
      frames: normalizeFrameTimings(packets, trackEnd),
      displayWidth,
      displayHeight,
      orderedRead: hasDeltaFrames && codedWidth * codedHeight <= MAX_ORDERED_DECODE_PIXELS,
    }
  } finally {
    input.dispose()
  }
}

async function scanSources(
  sources: TimelineDiffSource[],
  jobId: string,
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
      result.set(source.id, await readSourceMetadata(source, jobId))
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
  resolution: 'standard' | 'detailed',
): Promise<PairWorkspace> {
  const size = getComparisonSize(metadataA, metadataB, resolution)
  const openedA = await openVideoInput(sourceA)
  let openedB: OpenVideoInput
  try {
    openedB = await openVideoInput(sourceB)
  } catch (error) {
    openedA.input.dispose()
    throw error
  }

  try {
    return {
      clipA,
      clipB,
      a: createFrameReader(openedA, size, sourceA.hasAlpha, metadataA.orderedRead),
      b: createFrameReader(openedB, size, sourceB.hasAlpha, metadataB.orderedRead),
      orderedUntil: 0,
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
): FrameReader {
  return {
    input,
    sink: new CanvasSink(track, { ...size, fit: 'contain', alpha: hasAlpha, poolSize: 1 }),
    orderedRead,
  }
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

async function openOrderedBatch(
  workspace: PairWorkspace,
  request: TimelineDiffRequest,
  eventTimes: readonly number[],
  start: number,
  framesA: readonly FrameTiming[],
  framesB: readonly FrameTiming[],
): Promise<void> {
  if (
    !(workspace.a.orderedRead || workspace.b.orderedRead) ||
    workspace.clipA.reverse ||
    workspace.clipB.reverse ||
    start < workspace.orderedUntil
  )
    return
  await Promise.all([closeSequence(workspace.a), closeSequence(workspace.b)])
  const timesA: number[] = []
  const timesB: number[] = []
  let lastA = workspace.a.last?.timing
  let lastB = workspace.b.last?.timing
  const limit = Math.min(start + ORDERED_BATCH_INTERVALS, eventTimes.length - 1)
  let index = start

  for (; index < limit; index++) {
    const startTime = eventTimes[index]
    const endTime = eventTimes[index + 1]
    if (endTime - startTime <= 1e-7) continue
    const sampleTime = startTime + (endTime - startTime) / 2
    if (
      findActiveClip(request.clipsA, sampleTime) !== workspace.clipA ||
      findActiveClip(request.clipsB, sampleTime) !== workspace.clipB
    )
      break

    const a = getFrameRequest(workspace.clipA, framesA, sampleTime)
    const b = getFrameRequest(workspace.clipB, framesB, sampleTime)
    if (!a || !b) break
    if (a.timing !== lastA) timesA.push(a.time)
    if (b.timing !== lastB) timesB.push(b.time)
    lastA = a.timing
    lastB = b.timing
  }

  workspace.orderedUntil = index
  if (workspace.a.orderedRead && timesA.length > 1) {
    workspace.a.sequence = workspace.a.sink.canvasesAtTimestamps(timesA)
  }
  if (workspace.b.orderedRead && timesB.length > 1) {
    workspace.b.sequence = workspace.b.sink.canvasesAtTimestamps(timesB)
  }
}

async function closeSequence(reader: FrameReader): Promise<void> {
  const sequence = reader.sequence
  reader.sequence = undefined
  await sequence?.return()
}

function get2dContext(canvas: HTMLCanvasElement | OffscreenCanvas) {
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context || !('getImageData' in context)) {
    throw new Error('A 2D canvas context is unavailable in the analysis worker')
  }
  return context
}

function isOpaque(context: ReturnType<typeof get2dContext>): boolean {
  // 現行の型定義は OffscreenCanvas の属性取得を宣言していない。
  const actual = context as typeof context & {
    getContextAttributes?: () => { alpha: boolean }
  }
  return actual.getContextAttributes?.()?.alpha === false
}

async function getFrameCanvas(
  reader: FrameReader,
  { timing, time }: FrameRequest,
): Promise<HTMLCanvasElement | OffscreenCanvas> {
  if (reader.last?.timing === timing) return reader.last.canvas

  let result
  if (reader.sequence) {
    try {
      const next = await reader.sequence.next()
      // WebCodecs のタイムスタンプはマイクロ秒単位に丸められる。
      if (!next.done && next.value && Math.abs(next.value.timestamp - timing.timestamp) <= 1e-6) {
        result = next.value
      }
    } catch {
      // この時刻の単発取得で復旧できるか確認する。
    }
    if (!result) await closeSequence(reader)
  }
  result ??= await reader.sink.getCanvas(time)
  if (!result) throw new Error(`Frame at ${time.toFixed(6)} seconds could not be decoded`)

  reader.last = { timing, canvas: result.canvas }
  return result.canvas
}

function compareCanvases(
  workspace: PairWorkspace,
  canvasA: HTMLCanvasElement | OffscreenCanvas,
  canvasB: HTMLCanvasElement | OffscreenCanvas,
  colorThreshold: number,
): number {
  const contextA = get2dContext(canvasA)
  const contextB = get2dContext(canvasB)
  const imageA = contextA.getImageData(0, 0, workspace.width, workspace.height)
  const imageB = contextB.getImageData(0, 0, workspace.width, workspace.height)
  // 入力の形式ではなく、読み出した画素を保持する描画面の属性で判定する。
  const bothOpaque = isOpaque(contextA) && isOpaque(contextB)
  return calculatePixelDifferenceRate(
    imageA.data,
    imageB.data,
    workspace.width,
    workspace.height,
    colorThreshold,
    bothOpaque,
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

async function analyze(jobId: string, request: TimelineDiffRequest): Promise<void> {
  const sources = new Map(request.sources.map((source) => [source.id, source]))
  const metadataByMediaId = new Map<string, SourceMetadata>()
  const mediaIds = new Set([...request.clipsA, ...request.clipsB].map((clip) => clip.mediaId))
  let workspace: PairWorkspace | null = null
  let completedFrames = 0
  let totalFrames = 0
  let batch: TimelineDiffFrameScore[] = []
  let lastProgressAt = Date.now()
  let outcome: Extract<WorkerResponse, { type: 'finished' }>

  const flushProgress = () => {
    if (batch.length === 0) return
    post({
      type: 'progress',
      jobId,
      completedFrames,
      totalFrames,
      frames: batch,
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
    await Promise.allSettled([closeSequence(a), closeSequence(b)])
  }

  try {
    if (typeof OffscreenCanvas === 'undefined') {
      throw new UnsupportedMediaError('OffscreenCanvas is not supported in this browser')
    }
    if (request.clipsA.length === 0 || request.clipsB.length === 0) {
      throw new UnsupportedMediaError('Add video clips to both A and B tracks before analysis')
    }

    const scanList = [...mediaIds]
      .map((id) => sources.get(id))
      .filter((source): source is TimelineDiffSource => source !== undefined)
    const scannedSources = await scanSources(scanList, jobId)
    for (const [id, metadata] of scannedSources) metadataByMediaId.set(id, metadata)

    const eventTimes = collectTimelineDiffEventTimes(
      request.duration,
      request.clipsA,
      request.clipsB,
      new Map([...metadataByMediaId].map(([id, metadata]) => [id, metadata.frames])),
    )
    totalFrames = Math.max(0, eventTimes.length - 1)

    for (let index = 0; index < totalFrames; index++) {
      assertNotCancelled(jobId)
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
          await disposeWorkspace()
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
                request.resolution,
              )
            }

            assertNotCancelled(jobId)
            await openOrderedBatch(
              workspace,
              request,
              eventTimes,
              index,
              metadataA.frames,
              metadataB.frames,
            )
            // poolSize が1のため、両側を読み終えるまで反復を進めない。
            const [resultA, resultB] = await Promise.allSettled([
              getFrameCanvas(workspace.a, frameA),
              getFrameCanvas(workspace.b, frameB),
            ])
            assertNotCancelled(jobId)
            if (resultA.status === 'rejected') throw resultA.reason
            if (resultB.status === 'rejected') throw resultB.reason
            const differenceRate = compareCanvases(
              workspace,
              resultA.value,
              resultB.value,
              request.colorThreshold,
            )
            score = makeScore(
              startTime,
              endTime,
              clipA,
              clipB,
              'compared',
              undefined,
              differenceRate,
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

      batch.push(score)
      completedFrames = index + 1
      if (batch.length >= 1024 || Date.now() - lastProgressAt >= 500) flushProgress()
      if (index % 16 === 15) await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }

    outcome = {
      type: 'finished',
      jobId,
      status: 'complete',
      message: `Compared ${completedFrames} timeline intervals. Unavailable intervals remain marked in the lane.`,
    }
  } catch (error) {
    if (error instanceof CancelledAnalysisError || isCancelled(jobId)) {
      outcome = {
        type: 'finished',
        jobId,
        status: 'partial',
        message: 'Analysis cancelled. Results cover the inspected portion only.',
      }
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
    await disposeWorkspace()
    cancelledJobs.delete(jobId)
  }
  flushProgress()
  post(outcome)
  self.close()
}
