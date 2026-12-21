import { ALL_FORMATS, BlobSource, CanvasSink, Input } from 'mediabunny'
import { useEffect } from 'react'

import { ensureProResDecoder } from '../lib/media/prores'
import { LatestRequestGate } from '../lib/media/requestGate'
import { calculateMediaTime } from '../lib/media/timeline'
import { alignVideoFrameTime } from '../lib/media/timelineFrameRate'
import { usePlaybackStore } from '../stores/playbackStore'
import type { MediaFile, TimelineClip } from '../types'

export function useProResClipSync(
  canvasRef: React.RefObject<HTMLCanvasElement | null>,
  media: MediaFile | null,
  clip: TimelineClip | null,
  onFrameReady?: () => void,
): void {
  useEffect(() => {
    if (!media || media.playbackBackend !== 'mediabunny' || !clip) return

    let disposed = false
    let input: Input | null = null
    let sink: CanvasSink | null = null
    let sequence: ReturnType<CanvasSink['canvases']> | undefined
    let lastFrame: Awaited<ReturnType<CanvasSink['getCanvas']>> = null
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    const canReadAhead =
      !clip.reverse &&
      !media.variableFrameRate &&
      media.frameRate &&
      media.width &&
      media.height &&
      media.width * media.height <= 4096 * 2160
    let rendering = false
    let queuedRequest: { timelineTime: number; generation: number; onFrameGrid: boolean } | null =
      null
    const requestGate = new LatestRequestGate()
    let requestGeneration = requestGate.begin()

    const releaseSequence = () => {
      clearTimeout(idleTimer)
      const current = sequence
      sequence = undefined
      lastFrame = null
      void current?.return().catch(() => {})
    }

    const readFrame = async (source: CanvasSink, time: number) => {
      if (!canReadAhead) return source.getCanvas(time)
      clearTimeout(idleTimer)
      // 大きなシークを先頭から追いかけず、近いコマだけ順に取り出す。
      if (
        lastFrame &&
        (time < lastFrame.timestamp - 1e-10 || time >= lastFrame.timestamp + 5 * lastFrame.duration)
      ) {
        releaseSequence()
      }
      try {
        for (let i = 0; i <= 5; i++) {
          if (
            lastFrame &&
            time >= lastFrame.timestamp - 1e-10 &&
            time < lastFrame.timestamp + lastFrame.duration - 1e-10
          ) {
            return lastFrame
          }
          if (i === 5 || disposed) break
          sequence ??= source.canvases(time, clip.outPoint)
          const next = await sequence.next()
          if (disposed) return null
          if (next.done || next.value.timestamp > time + 1e-10) break
          lastFrame = next.value
        }
      } catch {
        // 連続取得に失敗した場合も、指定時刻の単発取得を試す。
      }
      releaseSequence()
      return disposed ? null : source.getCanvas(time)
    }

    const clearFrame = () => {
      const canvas = canvasRef.current
      const context = canvas?.getContext('2d')
      if (canvas) {
        canvas.dataset.frameReady = 'false'
        delete canvas.dataset.frameMediaTime
        delete canvas.dataset.frameMediaEndTime
        delete canvas.dataset.frameRequestedMediaTime
        delete canvas.dataset.frameMediaId
        delete canvas.dataset.frameClipId
        delete canvas.dataset.framePresentedGeneration
      }
      if (canvas && context) {
        context.clearRect(0, 0, canvas.width, canvas.height)
      }
      if (!usePlaybackStore.getState().isPlaying) {
        onFrameReady?.()
      }
    }

    const renderQueuedFrame = async () => {
      if (rendering || !sink) return
      rendering = true

      try {
        while (!disposed && queuedRequest !== null) {
          const request = queuedRequest
          queuedRequest = null

          const mediaTime = calculateMediaTime(request.timelineTime, clip)
          if (mediaTime === null) {
            releaseSequence()
            clearFrame()
            continue
          }

          const requestedMediaTime = request.onFrameGrid
            ? alignVideoFrameTime(
                mediaTime,
                clip.outPoint,
                media.frameRate,
                media.frameTimeResolution,
                media.firstFrameTime,
              )
            : mediaTime
          const frame = await readFrame(sink, requestedMediaTime)
          if (!disposed && sequence && !usePlaybackStore.getState().isPlaying) {
            idleTimer = setTimeout(releaseSequence, 1000)
          }
          if (!requestGate.isCurrent(request.generation)) {
            releaseSequence()
            continue
          }
          if (disposed || !frame) continue

          const frameStart = frame.timestamp
          const frameEnd = frame.timestamp + frame.duration
          // CanvasSink returns the last frame starting at or before the request.
          const frameMatchesRequest =
            Number.isFinite(frameStart) &&
            Number.isFinite(frameEnd) &&
            frameEnd > frameStart &&
            requestedMediaTime >= frameStart - 0.000001

          const canvas = canvasRef.current
          if (!canvas) continue

          const source = frame.canvas
          if (canvas.width !== source.width || canvas.height !== source.height) {
            canvas.width = source.width
            canvas.height = source.height
          }

          const context = canvas.getContext('2d', { alpha: media.hasAlpha ?? false })
          if (!context) continue

          context.clearRect(0, 0, canvas.width, canvas.height)
          context.drawImage(source, 0, 0, canvas.width, canvas.height)
          canvas.dataset.frameReady = 'true'
          if (frameMatchesRequest) {
            canvas.dataset.frameMediaTime = String(frameStart)
            canvas.dataset.frameMediaEndTime = String(frameEnd)
            canvas.dataset.frameRequestedMediaTime = String(requestedMediaTime)
            canvas.dataset.frameMediaId = media.id
            canvas.dataset.frameClipId = clip.id
            canvas.dataset.framePresentedGeneration = String(request.generation)
          } else {
            delete canvas.dataset.frameMediaTime
            delete canvas.dataset.frameMediaEndTime
            delete canvas.dataset.frameRequestedMediaTime
            delete canvas.dataset.frameMediaId
            delete canvas.dataset.frameClipId
            delete canvas.dataset.framePresentedGeneration
          }

          if (!usePlaybackStore.getState().isPlaying) {
            onFrameReady?.()
          }
        }
      } catch (error) {
        if (!disposed) {
          console.error('Failed to decode ProRes frame:', error)
        }
      } finally {
        rendering = false
        if (!disposed && queuedRequest !== null) {
          void renderQueuedFrame()
        }
      }
    }

    const requestFrame = (timelineTime: number, invalidateInFlight = false) => {
      if (disposed) return
      if (invalidateInFlight) {
        requestGeneration = requestGate.begin()
      }

      const { isPlaying, onFrameGrid } = usePlaybackStore.getState()
      if (!isPlaying) {
        clearFrame()
      }

      const canvas = canvasRef.current
      if (canvas) canvas.dataset.frameSeekGeneration = String(requestGeneration)

      queuedRequest = {
        timelineTime,
        generation: requestGeneration,
        onFrameGrid: !isPlaying && onFrameGrid,
      }
      void renderQueuedFrame()
    }

    clearFrame()
    if (canvasRef.current) {
      canvasRef.current.dataset.frameSeekGeneration = String(requestGeneration)
    }

    const initialize = async () => {
      try {
        await ensureProResDecoder()
        if (disposed) return

        input = new Input({
          formats: ALL_FORMATS,
          source: new BlobSource(media.file),
        })

        const track = await input.getPrimaryVideoTrack()
        if (disposed) return
        if (!track) {
          throw new Error('No video track found')
        }

        sink = new CanvasSink(track, {
          alpha: media.hasAlpha ?? false,
          poolSize: 3,
        })

        requestFrame(usePlaybackStore.getState().currentTime)
      } catch (error) {
        if (!disposed) {
          console.error('Failed to initialize ProRes decoder:', error)
        }
      }
    }

    const unsubscribe = usePlaybackStore.subscribe((state, previousState) => {
      const didSeek = state.seekRevision !== previousState.seekRevision
      if (didSeek || state.currentTime !== previousState.currentTime) {
        requestFrame(state.currentTime, didSeek || !state.isPlaying)
      } else if (previousState.isPlaying && !state.isPlaying) {
        requestFrame(state.currentTime, true)
      }
    })

    void initialize()

    return () => {
      disposed = true
      requestGate.invalidate()
      releaseSequence()
      queuedRequest = null
      unsubscribe()
      input?.dispose()
    }
  }, [canvasRef, media, clip, onFrameReady])
}
