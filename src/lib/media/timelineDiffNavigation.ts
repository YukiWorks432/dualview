import { usePlaybackStore } from '../../stores/playbackStore'
import { useTimelineDiffStore } from '../../stores/timelineDiffStore'
import { findNextTimelineDiffSegment } from './timelineDiff'
import type { TimelineDiffThumbnail } from './timelineDiffThumbnails'

export function inspectTimelineDiff(time: number, displayed?: TimelineDiffThumbnail) {
  const playback = usePlaybackStore.getState()
  if (playback.isPlaying) playback.pause()
  playback.seek(time, { exact: true })
  // 確定時に最大差分の位置が変わり、一覧用キャッシュから外れても選択時の画像を使う。
  const thumbnail = useTimelineDiffStore.getState().thumbnails.get(time) ?? displayed
  useTimelineDiffStore.setState({
    previewSeek: thumbnail
      ? { revision: usePlaybackStore.getState().seekRevision, thumbnail }
      : null,
  })
}

export function navigateTimelineDiffHighlight(direction: 'previous' | 'next') {
  const { segments } = useTimelineDiffStore.getState()
  const { currentTime, reviewLoop } = usePlaybackStore.getState()
  const segment = findNextTimelineDiffSegment(segments, reviewLoop?.time ?? currentTime, direction)
  if (segment) inspectTimelineDiff(segment.maxDifferenceTime)
}

export function handleTimelineDiffShortcut(event: KeyboardEvent): boolean {
  if (event.key === 'Escape') {
    const { reviewLoop } = usePlaybackStore.getState()
    if (!reviewLoop) return false
    event.preventDefault()
    inspectTimelineDiff(reviewLoop.time)
    return true
  }
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false
  if (event.code !== 'ArrowDown' && event.code !== 'ArrowUp') return false
  event.preventDefault()
  navigateTimelineDiffHighlight(event.code === 'ArrowDown' ? 'next' : 'previous')
  return true
}
