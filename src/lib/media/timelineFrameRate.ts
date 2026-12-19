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

export function getLastFrameTimeBefore(time: number, frameRate: number) {
  return (Math.ceil(time * frameRate - 0.000001) - 1) / frameRate
}

// Use the source frame whose nominal cell contains the playhead. Clamp the
// decoder request inside that cell even when container timestamps round across
// the playhead (for example, 29.97 fps against a 30 fps timeline).
export function alignVideoFrameTime(
  time: number,
  outPoint: number,
  frameRate?: number,
  timeResolution?: number,
  firstFrameTime = 0,
) {
  if (!frameRate || !timeResolution || timeResolution <= 2 * frameRate) return time
  const sourceFrame = Math.floor(time * frameRate + 0.000001)
  const phase = Math.max(
    0,
    firstFrameTime - Math.floor(firstFrameTime * frameRate + 0.000001) / frameRate,
  )
  const start =
    Math.ceil((sourceFrame / frameRate + phase) * timeResolution - 0.000001) / timeResolution
  const end =
    Math.floor(((sourceFrame + 1) / frameRate + phase) * timeResolution + 0.000001) / timeResolution
  // Stay clear of a boundary the native decoder might truncate to microseconds.
  return Math.min(
    outPoint,
    time < start - 0.000000001 ? start + 0.000002 : Math.min(time, end - 0.000002),
  )
}
