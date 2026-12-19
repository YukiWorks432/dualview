import { usePlaybackStore } from '../../stores/playbackStore'
import { useTimelineDiffStore } from '../../stores/timelineDiffStore'
import { buildTimelineDiffSegments, findNextTimelineDiffSegment } from './timelineDiff'
import { unconfirmedTimelineDiffFrames } from './timelineDiffParallel'

export function navigateTimelineDiffHighlight(direction: 'previous' | 'next') {
  const { segments, preview, completedFrames, areaThreshold } = useTimelineDiffStore.getState()
  const { currentTime, seek } = usePlaybackStore.getState()
  const provisional = buildTimelineDiffSegments(
    unconfirmedTimelineDiffFrames(preview, completedFrames),
    areaThreshold,
  )
  const segment = findNextTimelineDiffSegment(segments.concat(provisional), currentTime, direction)
  if (segment) seek(segment.maxDifferenceTime, { exact: true })
}

export function handleTimelineDiffShortcut(event: KeyboardEvent): boolean {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false
  if (event.code !== 'ArrowDown' && event.code !== 'ArrowUp') return false
  event.preventDefault()
  navigateTimelineDiffHighlight(event.code === 'ArrowDown' ? 'next' : 'previous')
  return true
}
