import { usePlaybackStore } from '../../stores/playbackStore'
import { useTimelineDiffStore } from '../../stores/timelineDiffStore'
import { findNextTimelineDiffSegment } from './timelineDiff'

export function inspectTimelineDiff(time: number) {
  const playback = usePlaybackStore.getState()
  if (playback.isPlaying) playback.pause()
  playback.seek(time, { exact: true })
  if (useTimelineDiffStore.getState().thumbnails.has(time)) {
    useTimelineDiffStore.setState({ previewSeek: usePlaybackStore.getState().seekRevision })
  }
}

export function navigateTimelineDiffHighlight(direction: 'previous' | 'next') {
  const { segments } = useTimelineDiffStore.getState()
  const { currentTime } = usePlaybackStore.getState()
  const segment = findNextTimelineDiffSegment(segments, currentTime, direction)
  if (segment) inspectTimelineDiff(segment.maxDifferenceTime)
}

export function handleTimelineDiffShortcut(event: KeyboardEvent): boolean {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false
  if (event.code !== 'ArrowDown' && event.code !== 'ArrowUp') return false
  event.preventDefault()
  navigateTimelineDiffHighlight(event.code === 'ArrowDown' ? 'next' : 'previous')
  return true
}
