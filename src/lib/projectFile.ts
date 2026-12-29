import { ASPECT_RATIO_PRESETS } from '../stores/projectStore'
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
    typeof value.type !== 'string' ||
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

function isTrack(value: unknown) {
  return (
    isObject(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    (value.type == null || typeof value.type === 'string') &&
    (value.color == null || typeof value.color === 'string') &&
    Array.isArray(value.clips) &&
    value.clips.every(
      (clip: unknown) =>
        isObject(clip) &&
        typeof clip.id === 'string' &&
        typeof clip.mediaId === 'string' &&
        (clip.trackId == null || typeof clip.trackId === 'string') &&
        (clip.label == null || typeof clip.label === 'string') &&
        (clip.inPoint == null || Number.isFinite(clip.inPoint)) &&
        (clip.outPoint == null || Number.isFinite(clip.outPoint)) &&
        (clip.speed == null || Number.isFinite(clip.speed)) &&
        Number.isFinite(clip.startTime) &&
        Number.isFinite(clip.endTime),
    )
  )
}

function validateTimeline(timeline: Record<string, unknown>) {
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
    !timeline.tracks.every(isTrack) ||
    (timeline.markers != null &&
      (!Array.isArray(timeline.markers) ||
        !timeline.markers.every(
          (marker: unknown) =>
            isObject(marker) &&
            (marker.id == null || typeof marker.id === 'string') &&
            (marker.color == null || typeof marker.color === 'string') &&
            Number.isFinite(marker.time) &&
            typeof marker.label === 'string',
        )))
  )
    throw new Error('Invalid timeline tracks, clips or markers')
}

// 設定全体を持たない旧版では復元時の既定値を使う。指定された場合は描画に必要な値を確認する。
function validateComparisonSettings(settings: Record<string, unknown>) {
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
  const aspect = settings.aspectRatioSettings
  if (
    aspect != null &&
    (!isObject(aspect) ||
      typeof aspect.preset !== 'string' ||
      !Object.hasOwn(ASPECT_RATIO_PRESETS, aspect.preset) ||
      (aspect.resolutionPreset != null && typeof aspect.resolutionPreset !== 'string') ||
      [
        aspect.customWidth,
        aspect.customHeight,
        aspect.customResolutionWidth,
        aspect.customResolutionHeight,
      ].some((size) => size != null && !Number.isFinite(size)))
  )
    throw new Error('Invalid aspect ratio preset or resolution')
  const quad = settings.quadViewSettings
  if (
    quad != null &&
    (!isObject(quad) ||
      !Array.isArray(quad.sources) ||
      quad.sources.length !== 4 ||
      !quad.sources.every((source) => source === null || typeof source === 'string'))
  ) {
    throw new Error('Invalid quad view sources')
  }
  const morph = settings.morphologicalSettings
  if (
    morph != null &&
    (!isObject(morph) ||
      !Array.isArray(morph.operations) ||
      !morph.operations.every((op) =>
        ['erosion', 'dilation', 'opening', 'closing', 'gradient'].includes(op),
      ) ||
      (morph.elementSize !== 3 && morph.elementSize !== 5 && morph.elementSize !== 7))
  ) {
    throw new Error('Invalid morphological operations or kernel size')
  }
  const grid = settings.gridTileSettings
  if (
    grid != null &&
    (!isObject(grid) ||
      !Number.isInteger(grid.tileSize) ||
      !inRange(grid.tileSize, 8, 256) ||
      !inRange(grid.animationSpeed, 0.1, 5))
  ) {
    throw new Error('Invalid grid tile size or speed')
  }
  const loupe = settings.radialLoupeSettings
  if (
    loupe != null &&
    (!isObject(loupe) ||
      (loupe.radius !== undefined && !inRange(loupe.radius, 50, 300)) ||
      (loupe.magnification !== undefined && !inRange(loupe.magnification, 2, 16)))
  )
    throw new Error('Invalid radial loupe settings')
  const pixels = settings.pixelGridSettings
  if (
    pixels != null &&
    (!isObject(pixels) || (pixels.gridColor !== undefined && typeof pixels.gridColor !== 'string'))
  )
    throw new Error('Invalid pixel grid color')
  const scopes = settings.scopesSettings
  if (
    scopes != null &&
    (!isObject(scopes) ||
      !Number.isFinite(scopes.scopeIntensity) ||
      typeof scopes.scopeSource !== 'string')
  )
    throw new Error('Invalid scope intensity or source')
  const webgl = settings.webglComparisonSettings
  if (
    webgl != null &&
    (!isObject(webgl) ||
      (webgl.webglZoom != null && !Number.isFinite(webgl.webglZoom)) ||
      (webgl.mode !== undefined && typeof webgl.mode !== 'string') ||
      (webgl.amplification !== undefined && !Number.isFinite(webgl.amplification)))
  )
    throw new Error('Invalid WebGL comparison settings')
  const output = settings.exportSettings
  if (
    output != null &&
    (!isObject(output) ||
      typeof output.format !== 'string' ||
      ((output.spotlightSpeed !== undefined ||
        output.sweepStyle === 'spotlight' ||
        output.sweepStyle === 'spotlight-circle') &&
        !Number.isFinite(output.spotlightSpeed)))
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

  if (typeof timelineState !== 'string' || typeof projectSettings !== 'string')
    throw new Error('Missing timeline or project settings')
  validateTimeline(parseObject(timelineState, 'timeline'))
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
