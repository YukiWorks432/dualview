import { ASPECT_RATIO_PRESETS } from '../stores/projectStore'
import type { MediaManifestEntry } from './indexedDB'

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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
    typeof value.type !== 'string'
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
    Array.isArray(value.clips) &&
    value.clips.every(
      (clip: unknown) =>
        isObject(clip) &&
        typeof clip.id === 'string' &&
        typeof clip.mediaId === 'string' &&
        (clip.label == null || typeof clip.label === 'string') &&
        Number.isFinite(clip.startTime) &&
        Number.isFinite(clip.endTime),
    )
  )
}

// 設定全体を持たない旧版では復元時の既定値を使う。指定された場合は描画に必要な値を確認する。
function validateComparisonSettings(settings: Record<string, unknown>) {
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
      typeof grid.tileSize !== 'number' ||
      !Number.isInteger(grid.tileSize) ||
      grid.tileSize < 8 ||
      grid.tileSize > 256 ||
      !Number.isFinite(grid.animationSpeed))
  ) {
    throw new Error('Invalid grid tile size or speed')
  }
  const loupe = settings.radialLoupeSettings
  if (
    loupe != null &&
    (!isObject(loupe) ||
      (loupe.radius !== undefined && !Number.isFinite(loupe.radius)) ||
      (loupe.magnification !== undefined && !Number.isFinite(loupe.magnification)))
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
  const timeline = parseObject(timelineState, 'timeline')
  if (
    !Array.isArray(timeline.tracks) ||
    !timeline.tracks.every(isTrack) ||
    (timeline.markers != null &&
      (!Array.isArray(timeline.markers) ||
        !timeline.markers.every(
          (marker: unknown) =>
            isObject(marker) && Number.isFinite(marker.time) && typeof marker.label === 'string',
        )))
  ) {
    throw new Error('Invalid timeline tracks, clips or markers')
  }
  const settings = parseObject(projectSettings, 'project settings')
  validateComparisonSettings(settings)
  const aspect = settings.aspectRatioSettings
  if (
    aspect != null &&
    (!isObject(aspect) ||
      typeof aspect.preset !== 'string' ||
      !Object.hasOwn(ASPECT_RATIO_PRESETS, aspect.preset))
  ) {
    throw new Error('Invalid aspect ratio preset')
  }
  if (settings.sliderPosition != null && !Number.isFinite(settings.sliderPosition))
    throw new Error('Invalid slider position')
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
