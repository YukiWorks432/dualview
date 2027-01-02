import { useLayoutEffect, type RefObject } from 'react'

import { isPausedVisualFrameReady, type VideoFrameElement } from '../../lib/media/frameSource'
import { formatTime } from '../../lib/utils'
import { usePlaybackStore } from '../../stores/playbackStore'
import { useTimelineDiffStore } from '../../stores/timelineDiffStore'
import { useTimelineStore } from '../../stores/timelineStore'
import { DifferenceThumbnails } from '../timeline/TimelineDiffList'

export function DifferencePreview({ container }: { container: RefObject<HTMLDivElement | null> }) {
  const revision = useTimelineDiffStore((state) => state.previewSeek)
  const time = usePlaybackStore((state) =>
    state.seekRevision === revision && !state.isPlaying && !state.isExporting
      ? state.currentTime
      : null,
  )
  const thumbnail = useTimelineDiffStore((state) =>
    time === null ? undefined : state.thumbnails.get(time),
  )

  useLayoutEffect(() => {
    if (revision === null) return
    const finish = () => {
      if (useTimelineDiffStore.getState().previewSeek === revision)
        useTimelineDiffStore.setState({ previewSeek: null })
    }
    if (!thumbnail || time === null) {
      finish()
      return
    }

    const tracks = useTimelineStore.getState().tracks
    const targets = ['a', 'b'].map((track) => ({
      selector: `video[data-track="${track}"], canvas[data-track="${track}"]`,
      clip: tracks
        .find((item) => item.type === track)
        ?.clips.find((item) => item.startTime <= time && time < item.endTime),
    }))
    const deadline = performance.now() + 3600
    let frame: number
    const check = () => {
      let ready = true
      for (const { selector, clip } of targets) {
        const source = container.current?.querySelector<VideoFrameElement>(selector)
        // 音声比較などで両方の映像を表示しない場合は、読み込み待ちを出さない。
        if (!clip || !source) return finish()
        if (!isPausedVisualFrameReady(source, clip, time, false)) ready = false
      }
      if (ready || performance.now() >= deadline) finish()
      else frame = requestAnimationFrame(check)
    }
    check()
    return () => cancelAnimationFrame(frame)
  }, [container, revision, thumbnail, time])

  if (!thumbnail) return null
  return (
    <div className="pointer-events-none absolute inset-0 z-40 grid place-items-center bg-black/75 p-3">
      <div
        role="status"
        aria-label="Cached difference preview"
        className="w-full max-w-3xl rounded-lg border border-white/15 bg-surface p-3 shadow-xl"
      >
        <div className="mb-2 flex items-center gap-2 text-xs text-text-primary">
          <strong className="rounded bg-amber-300/15 px-1.5 py-0.5 text-amber-300">Preview</strong>
          <span className="tabular-nums">{formatTime(thumbnail.sampleTime)}</span>
          <span className="text-text-secondary">Thumbnails · Loading A and B…</span>
        </div>
        <DifferenceThumbnails thumbnail={thumbnail} size="preview" />
      </div>
    </div>
  )
}
