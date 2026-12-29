import { comparisonModeDefinitions } from '../config/comparisonModes'
import { prepareMediaFile } from '../stores/mediaStore'
import { useProjectStore } from '../stores/projectStore'
import { useTimelineStore } from '../stores/timelineStore'
import type { MediaFile, TimelineTrack } from '../types'
import type { ProjectRecord } from './indexedDB'
import type { ClipKeyframes } from './keyframes'
import { calculateTimelineDuration } from './media/timeline'
import { getTimelineFrameRate } from './media/timelineFrameRate'

export interface PreparedProject {
  record: ProjectRecord
  files: MediaFile[]
  timeline: Partial<ReturnType<typeof useTimelineStore.getState>>
  settings: Partial<ReturnType<typeof useProjectStore.getState>>
  keyframes: Map<string, ClipKeyframes>
}

export function disposeProjectMedia(files: MediaFile[]): void {
  for (const file of files) {
    if (file.url.startsWith('blob:')) URL.revokeObjectURL(file.url)
  }
}

// No live store is changed until all parsing and media decoding has succeeded.
export async function prepareProject(
  record: ProjectRecord,
  mediaBlobs: ReadonlyMap<string, Blob>,
  isCurrent: () => boolean,
): Promise<PreparedProject | null> {
  const files: MediaFile[] = []
  try {
    const timeline = JSON.parse(record.timelineState)
    const settings = JSON.parse(record.projectSettings)
    for (const entry of record.mediaManifest) {
      if (!isCurrent()) {
        disposeProjectMedia(files)
        return null
      }
      if (entry.type !== 'video' && entry.type !== 'image') continue
      const blob = mediaBlobs.get(entry.id)
      if (entry.reference) {
        if (entry.reference.handle) {
          try {
            const source = await entry.reference.handle.getFile()
            if (
              source.size === entry.reference.size &&
              source.lastModified === entry.reference.lastModified
            ) {
              const prepared = await prepareMediaFile(source)
              files.push({ ...prepared, id: entry.id, reference: entry.reference })
              continue
            }
          } catch {
            /* 再許可・移動・差し替えが必要な素材は、編集を保持して再指定に委ねる。 */
          }
        }
        files.push({
          ...entry,
          type: entry.type,
          file: new File([], entry.name, { type: entry.reference.type }),
          url: '',
          status: 'error',
          needsRelink: true,
          statusMessage: '素材を再指定してください',
        })
        continue
      }
      if (!blob) continue
      const media = await prepareMediaFile(new File([blob], entry.name, { type: blob.type }))
      files.push({ ...media, id: entry.id })
    }
    if (!isCurrent()) {
      disposeProjectMedia(files)
      return null
    }

    const mediaIds = new Set(files.map((file) => file.id))
    const tracks: TimelineTrack[] = (timeline.tracks as TimelineTrack[]).map((track) => ({
      ...track,
      acceptedTypes: ['video', 'image'],
      clips: track.clips.filter((clip) => mediaIds.has(clip.mediaId)),
    }))
    const clipIds = new Set(tracks.flatMap((track) => track.clips.map((clip) => clip.id)))
    let keyframes = new Map<string, ClipKeyframes>()
    if (record.keyframeData) {
      // Keep compatibility with legacy records whose optional keyframe data is invalid.
      try {
        keyframes = new Map(
          (JSON.parse(record.keyframeData) as [string, ClipKeyframes][]).filter(([clipId]) =>
            clipIds.has(clipId),
          ),
        )
      } catch {
        keyframes = new Map()
      }
    }
    const defaults = useProjectStore.getInitialState()
    return {
      record,
      files,
      timeline: {
        tracks,
        currentTime: timeline.currentTime ?? 0,
        duration: calculateTimelineDuration(tracks),
        zoom: timeline.zoom || 1,
        playbackSpeed: timeline.playbackSpeed || 1,
        loopRegion: timeline.loopRegion || null,
        frameRate: getTimelineFrameRate(tracks, files),
        markers: timeline.markers || [],
        snapEnabled: timeline.snapEnabled ?? true,
        snapThreshold: timeline.snapThreshold || 0.1,
        rippleEnabled: timeline.rippleEnabled ?? false,
        isPlaying: false,
        shuttleSpeed: 0,
        selectedClipId: null,
        selectedClipIds: [],
        clipboardClipId: null,
      },
      settings: {
        comparisonMode: comparisonModeDefinitions.some(
          (definition) => definition.mode === settings.comparisonMode,
        )
          ? settings.comparisonMode
          : 'slider',
        blendMode: settings.blendMode || 'difference',
        splitLayout: settings.splitLayout || '2x1',
        sliderPosition: settings.sliderPosition ?? 50,
        sliderOrientation: settings.sliderOrientation || 'vertical',
        hideSlider: settings.hideSlider ?? false,
        // 古いプロジェクトでは設定の一部だけが存在する。保存時になかった値は現在の既定値を使う。
        aspectRatioSettings: { ...defaults.aspectRatioSettings, ...settings.aspectRatioSettings },
        webglComparisonSettings: {
          ...defaults.webglComparisonSettings,
          ...settings.webglComparisonSettings,
        },
        scopesSettings: { ...defaults.scopesSettings, ...settings.scopesSettings },
        quadViewSettings: { ...defaults.quadViewSettings, ...settings.quadViewSettings },
        radialLoupeSettings: { ...defaults.radialLoupeSettings, ...settings.radialLoupeSettings },
        gridTileSettings: { ...defaults.gridTileSettings, ...settings.gridTileSettings },
        pixelGridSettings: { ...defaults.pixelGridSettings, ...settings.pixelGridSettings },
        morphologicalSettings: {
          ...defaults.morphologicalSettings,
          ...settings.morphologicalSettings,
        },
        exportSettings: { ...defaults.exportSettings, ...settings.exportSettings },
      },
      keyframes,
    }
  } catch (error) {
    disposeProjectMedia(files)
    throw error
  }
}
