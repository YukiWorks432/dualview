import type { TimelineDiffRequest } from './timelineDiffParallel'

export const TIMELINE_DIFF_THUMBNAIL_LIMIT = 300

export interface TimelineDiffThumbnail {
  sampleTime: number
  images: [a: Blob, b: Blob, mask: Blob]
}

export interface TimelineDiffThumbnailRequest {
  type: 'thumbnails'
  input: TimelineDiffRequest
  sampleTimes: number[]
}

export interface TimelineDiffThumbnailResponse {
  sampleTime: number
  thumbnail: TimelineDiffThumbnail | null
}

export function retainTimelineDiffThumbnails(
  cache: ReadonlyMap<number, TimelineDiffThumbnail>,
  incoming: readonly TimelineDiffThumbnail[],
  peaks: ReadonlySet<number>,
  displayed: ReadonlySet<number>,
): ReadonlyMap<number, TimelineDiffThumbnail> {
  if (!cache.size && !incoming.length) return cache

  const next = new Map(cache)
  for (const time of next.keys()) {
    if (!peaks.has(time)) next.delete(time)
  }
  for (const thumbnail of incoming) {
    if (!peaks.has(thumbnail.sampleTime)) continue
    next.delete(thumbnail.sampleTime)
    next.set(thumbnail.sampleTime, thumbnail)
  }
  for (const time of next.keys()) {
    if (next.size <= TIMELINE_DIFF_THUMBNAIL_LIMIT) break
    if (!displayed.has(time)) next.delete(time)
  }
  return next
}
