import type { MediaFile, TimelineTrack } from '../../types'
import { DEFAULT_FRAME_RATE } from '../utils'

type ClipRateTrack = Pick<TimelineTrack, 'type'> & { clips: readonly { mediaId: string }[] }
type VideoRate = Pick<MediaFile, 'id' | 'type' | 'frameRate'>

export function getTimelineFrameRate(
  tracks: readonly ClipRateTrack[],
  files: readonly VideoRate[],
) {
  const rates = new Map(
    files.flatMap((file) =>
      file.type === 'video' &&
      file.frameRate &&
      Number.isFinite(file.frameRate) &&
      file.frameRate > 0
        ? [[file.id, file.frameRate] as const]
        : [],
    ),
  )
  let frameRate = 0
  for (const track of tracks) {
    if (track.type !== 'a' && track.type !== 'b') continue
    for (const clip of track.clips) {
      frameRate = Math.max(frameRate, rates.get(clip.mediaId) ?? 0)
    }
  }
  return frameRate || DEFAULT_FRAME_RATE
}

// A frame can begin inside its nominal timeline cell because of its start
// phase or the container's timestamp grid. Keep the playhead on that grid.
export function alignVideoFrameTime(
  time: number,
  frameRate?: number,
  timeResolution?: number,
  firstFrameTime = 0,
) {
  if (!frameRate || !timeResolution || timeResolution <= 2 * frameRate) return time
  const boundary = Math.round(time * frameRate) / frameRate
  if (Math.abs(boundary - time) > 0.000001) return time
  const phase = Math.max(
    0,
    firstFrameTime - Math.floor(firstFrameTime * frameRate + 0.000001) / frameRate,
  )
  const timestamp = Math.ceil((boundary + phase) * timeResolution - 0.000001) / timeResolution
  // Some native decoders truncate the seek value to whole microseconds.
  return timestamp > time + 0.000000001 ? timestamp + 0.000002 : time
}
