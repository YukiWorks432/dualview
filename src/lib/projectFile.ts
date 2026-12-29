import { ASPECT_RATIO_PRESETS, useProjectStore } from '../stores/projectStore'
import type { MediaManifestEntry } from './indexedDB'

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function inRange(value: unknown, min: number, max: number) {
  return typeof value === 'number' && value >= min && value <= max
}

export function hasProjectDetails(value: unknown): value is Record<string, unknown> & {
  name: string
  description: string
  tags: string[]
  thumbnail?: string | null
} {
  return (
    isObject(value) &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    Array.isArray(value.tags) &&
    value.tags.every((tag) => typeof tag === 'string') &&
    (value.thumbnail == null || typeof value.thumbnail === 'string')
  )
}

function isMediaEntry(value: unknown): value is MediaManifestEntry {
  if (
    !isObject(value) ||
    typeof value.id !== 'string' ||
    typeof value.name !== 'string' ||
    (value.type !== 'video' && value.type !== 'image') ||
    (value.width !== undefined && !Number.isFinite(value.width)) ||
    (value.height !== undefined && !Number.isFinite(value.height)) ||
    (value.duration !== undefined && !Number.isFinite(value.duration)) ||
    (value.waveformPeaks !== undefined &&
      (!Array.isArray(value.waveformPeaks) || !value.waveformPeaks.every(Number.isFinite))) ||
    (value.promptText !== undefined && typeof value.promptText !== 'string')
  )
    return false
  const ref = value.reference
  return (
    ref === undefined ||
    (isObject(ref) &&
      typeof ref.name === 'string' &&
      typeof ref.type === 'string' &&
      Number.isFinite(ref.size) &&
      Number.isFinite(ref.lastModified))
  )
}

function parseObject(text: string, label: string) {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error(`Invalid ${label} JSON`)
  }
  if (!isObject(data)) throw new Error(`Expected an object for ${label}`)
  return data
}

function isTrack(value: unknown, mediaIds: Set<string>) {
  return (
    isObject(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.type === 'string' &&
    ['a', 'b', 'audio', 'text', 'media'].includes(value.type) &&
    (value.color == null || typeof value.color === 'string') &&
    Array.isArray(value.clips) &&
    value.clips.every(
      (clip: unknown) =>
        isObject(clip) &&
        typeof clip.id === 'string' &&
        typeof clip.mediaId === 'string' &&
        mediaIds.has(clip.mediaId) &&
        clip.trackId === value.id &&
        (clip.label == null || typeof clip.label === 'string') &&
        Number.isFinite(clip.inPoint) &&
        Number.isFinite(clip.outPoint) &&
        (clip.speed == null || Number.isFinite(clip.speed)) &&
        Number.isFinite(clip.startTime) &&
        Number.isFinite(clip.endTime),
    )
  )
}

function validateTimeline(timeline: Record<string, unknown>, mediaIds: Set<string>) {
  // 目盛りの反復回数はズームから決まる。編集画面で設定できる範囲に限る。
  if (timeline.zoom !== undefined && !inRange(timeline.zoom, 0.000001, 1000))
    throw new Error('Invalid timeline zoom')
  const loop = timeline.loopRegion
  if (
    (timeline.currentTime != null && !Number.isFinite(timeline.currentTime)) ||
    (timeline.playbackSpeed != null && !Number.isFinite(timeline.playbackSpeed)) ||
    (timeline.snapThreshold != null && !Number.isFinite(timeline.snapThreshold)) ||
    (loop != null &&
      (!isObject(loop) || !Number.isFinite(loop.inPoint) || !Number.isFinite(loop.outPoint)))
  )
    throw new Error('Invalid timeline playback settings')
  if (
    !Array.isArray(timeline.tracks) ||
    !timeline.tracks.every((track) => isTrack(track, mediaIds)) ||
    (timeline.markers != null &&
      (!Array.isArray(timeline.markers) ||
        !timeline.markers.every(
          (marker: unknown) =>
            isObject(marker) &&
            typeof marker.id === 'string' &&
            (marker.color == null || typeof marker.color === 'string') &&
            Number.isFinite(marker.time) &&
            typeof marker.label === 'string',
        )))
  )
    throw new Error('Invalid timeline tracks, clips or markers')
}

// 旧版で省略された項目は復元時に補う。指定された単純な値は既定値と同じ型を要求する。
function readGroup(value: unknown, defaults: object, label: string) {
  if (value == null) return
  if (!isObject(value)) throw new Error('Invalid ' + label)
  for (const [key, fallback] of Object.entries(defaults)) {
    const field = value[key]
    if (field === undefined || typeof fallback === 'object') continue
    if (typeof field !== typeof fallback || (typeof field === 'number' && !Number.isFinite(field)))
      throw new Error(`Invalid ${label}: ${key}`)
  }
  return value
}

function validateComparisonSettings(settings: Record<string, unknown>) {
  const defaults = useProjectStore.getInitialState()
  if (
    settings.blendMode != null &&
    (typeof settings.blendMode !== 'string' ||
      !['difference', 'overlay', 'multiply', 'screen'].includes(settings.blendMode))
  )
    throw new Error('Invalid blend mode')
  if (settings.splitLayout != null && typeof settings.splitLayout !== 'string')
    throw new Error('Invalid split layout')
  if (settings.sliderOrientation != null && typeof settings.sliderOrientation !== 'string')
    throw new Error('Invalid slider orientation')
  if (settings.sliderPosition != null && !Number.isFinite(settings.sliderPosition))
    throw new Error('Invalid slider position')
  const aspect = readGroup(
    settings.aspectRatioSettings,
    defaults.aspectRatioSettings,
    'aspect ratio or resolution',
  )
  if (
    aspect &&
    (typeof aspect.preset !== 'string' || !Object.hasOwn(ASPECT_RATIO_PRESETS, aspect.preset))
  )
    throw new Error('Invalid aspect ratio preset or resolution')
  const quad = readGroup(settings.quadViewSettings, defaults.quadViewSettings, 'quad view')
  if (
    quad &&
    (!Array.isArray(quad.sources) ||
      quad.sources.length !== 4 ||
      !quad.sources.every((source) => source === null || typeof source === 'string') ||
      (quad.expandedQuadrant != null &&
        (!Number.isInteger(quad.expandedQuadrant) || !inRange(quad.expandedQuadrant, 0, 3))))
  ) {
    throw new Error('Invalid quad view sources or quadrant')
  }
  const morph = readGroup(
    settings.morphologicalSettings,
    defaults.morphologicalSettings,
    'morphological settings',
  )
  if (
    morph &&
    (!Array.isArray(morph.operations) ||
      !morph.operations.every((op) =>
        ['erosion', 'dilation', 'opening', 'closing', 'gradient'].includes(op),
      ) ||
      (morph.elementSize !== 3 && morph.elementSize !== 5 && morph.elementSize !== 7))
  ) {
    throw new Error('Invalid morphological operations or kernel size')
  }
  const grid = readGroup(
    settings.gridTileSettings,
    defaults.gridTileSettings,
    'grid tile size or speed',
  )
  if (
    grid &&
    (!Number.isInteger(grid.tileSize) ||
      !inRange(grid.tileSize, 8, 256) ||
      !inRange(grid.animationSpeed, 0.1, 5))
  ) {
    throw new Error('Invalid grid tile size or speed')
  }
  const loupe = readGroup(
    settings.radialLoupeSettings,
    defaults.radialLoupeSettings,
    'radial loupe',
  )
  if (
    loupe &&
    ((loupe.radius !== undefined && !inRange(loupe.radius, 50, 300)) ||
      (loupe.magnification !== undefined && !inRange(loupe.magnification, 2, 16)) ||
      (loupe.lockedPosition != null &&
        (!isObject(loupe.lockedPosition) ||
          !Number.isFinite(loupe.lockedPosition.x) ||
          !Number.isFinite(loupe.lockedPosition.y))))
  )
    throw new Error('Invalid radial loupe settings')
  readGroup(settings.pixelGridSettings, defaults.pixelGridSettings, 'pixel grid color')
  const scopes = readGroup(
    settings.scopesSettings,
    defaults.scopesSettings,
    'scope intensity or source',
  )
  if (scopes && (scopes.scopeIntensity === undefined || scopes.scopeSource === undefined))
    throw new Error('Invalid scope intensity or source')
  const webgl = readGroup(
    settings.webglComparisonSettings,
    defaults.webglComparisonSettings,
    'WebGL comparison',
  )
  if (webgl?.webglZoom !== undefined && !inRange(webgl.webglZoom, 1, 10))
    throw new Error('Invalid WebGL zoom')
  const roi = webgl?.roi
  if (
    roi != null &&
    (!isObject(roi) || ![roi.x, roi.y, roi.width, roi.height].every(Number.isFinite))
  )
    throw new Error('Invalid WebGL region')
  const output = readGroup(settings.exportSettings, defaults.exportSettings, 'export settings')
  if (
    output &&
    ((output.format !== undefined &&
      output.format !== 'webm' &&
      output.format !== 'mp4' &&
      output.format !== 'gif') ||
      (output.gifPreset !== undefined &&
        (typeof output.gifPreset !== 'string' ||
          !['small', 'medium', 'large', 'hd'].includes(output.gifPreset))) ||
      (output.sliderPosition !== undefined && !inRange(output.sliderPosition, 0, 100)) ||
      [output.videoLoops, output.sweepsPerLoop].some(
        (count) => count !== undefined && (!Number.isInteger(count) || !inRange(count, 1, 10)),
      ))
  )
    throw new Error('Invalid export settings')
}

export function parseProjectFile(text: string) {
  const data = parseObject(text, 'project file')
  if (data.version !== 1 && data.version !== 2) throw new Error('Unsupported project file version')
  const project = data.project
  if (!hasProjectDetails(project)) {
    throw new Error('Invalid project name, description, tags or thumbnail')
  }
  const { mediaManifest, timelineState, projectSettings } = project
  if (!Array.isArray(mediaManifest) || !mediaManifest.every(isMediaEntry)) {
    throw new Error('Invalid media manifest')
  }
  if (
    !Array.isArray(data.mediaFiles) ||
    !data.mediaFiles.every(
      (item: unknown): item is { id: string; type: string; data: string } =>
        isObject(item) &&
        typeof item.id === 'string' &&
        typeof item.type === 'string' &&
        typeof item.data === 'string',
    )
  )
    throw new Error('Invalid embedded media')
  const embedded = new Set(data.mediaFiles.map((item) => item.id))
  const mediaIds = new Set(mediaManifest.map((entry) => entry.id))
  if (embedded.size !== data.mediaFiles.length || mediaIds.size !== mediaManifest.length)
    throw new Error('Duplicate media ID')
  if (mediaManifest.some((entry) => !entry.reference && !embedded.has(entry.id)))
    throw new Error('Missing embedded media')

  if (typeof timelineState !== 'string' || typeof projectSettings !== 'string')
    throw new Error('Missing timeline or project settings')
  validateTimeline(parseObject(timelineState, 'timeline'), mediaIds)
  validateComparisonSettings(parseObject(projectSettings, 'project settings'))
  return {
    project: {
      ...project,
      thumbnail: project.thumbnail ?? null,
      timelineState,
      projectSettings,
      mediaManifest,
      keyframeData: typeof project.keyframeData === 'string' ? project.keyframeData : undefined,
    },
    mediaFiles: data.mediaFiles,
  }
}
