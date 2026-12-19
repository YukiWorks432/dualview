import type { MediaFile, TimelineTrack } from '../../types'

export const DEFAULT_TIMELINE_FRAME_RATE = 30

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
  return frameRate || DEFAULT_TIMELINE_FRAME_RATE
}

// A container can round a CFR picture timestamp to its own, coarser time grid.
// Seek through the rounding at nominal frame boundaries while keeping the clock intact.
export function alignVideoFrameTime(time: number, frameRate?: number, timeResolution?: number) {
  if (!frameRate || !timeResolution || timeResolution <= 2 * frameRate) return time
  const boundary = Math.round(time * frameRate) / frameRate
  if (Math.abs(boundary - time) > 0.000001) return time
  return Math.max(time, Math.ceil(boundary * timeResolution - 0.000001) / timeResolution)
}
