/**
 * Persistence Store (PERSIST-001, PERSIST-002, PERSIST-003, PERSIST-004, PROJECT-001)
 *
 * Manages project persistence to IndexedDB with:
 * - Auto-save with debouncing
 * - Project load/restore
 * - Project export/import as .dualview files
 * - Project metadata (title, description, tags)
 */

import { v4 as uuidv4 } from 'uuid'
import { create } from 'zustand'
import { shallow } from 'zustand/shallow'

import {
  initDB,
  saveProjectWithMedia,
  getProject,
  getAllProjects,
  deleteProject as deleteProjectFromDB,
  getProjectMediaBlobs,
  estimateStorageUsage,
  isIndexedDBAvailable,
  type ProjectRecord,
  type MediaManifestEntry,
} from '../lib/indexedDB'
import { LatestRequestGate } from '../lib/media/requestGate'
import { deleteReview } from '../lib/media/timelineReview'
import { hasProjectDetails, parseProjectFile } from '../lib/projectFile'
import {
  disposeProjectMedia,
  prepareProject,
  type PreparedProject,
} from '../lib/projectPreparation'
import { projectSession } from '../lib/projectSession'
import type { MediaFile, TimelineTrack } from '../types'
import { useHistoryStore } from './historyStore'
import { useKeyframeStore } from './keyframeStore'
import { useMediaStore } from './mediaStore'
import { usePlaybackStore } from './playbackStore'
import { useProjectStore } from './projectStore'
import { useTimelineStore } from './timelineStore'

export type SaveStatus = 'saved' | 'saving' | 'unsaved' | 'error'

export interface ProjectMetadata {
  id: string
  name: string
  description: string
  tags: string[]
  createdAt: Date
  updatedAt: Date
  thumbnail: string | null
}

interface PersistenceStore {
  // State
  currentProjectId: string | null
  needsProjectSelection: boolean
  projectMetadata: ProjectMetadata | null
  saveStatus: SaveStatus
  lastSavedAt: Date | null
  isLoading: boolean
  error: string | null
  invalidProjectCount: number
  projects: ProjectMetadata[] // List of all saved projects
  storageUsage: { used: number; quota: number; percentUsed: number }
  isIndexedDBSupported: boolean

  // Auto-save timer
  _autoSaveTimeoutId: ReturnType<typeof setTimeout> | null
  _autoSaveDelay: number // ms
  _changeRevision: number

  // Actions
  init: () => Promise<void>
  createNewProject: (name?: string) => Promise<string | null>
  saveCurrentProject: () => Promise<boolean>
  loadProject: (projectId: string) => Promise<boolean>
  deleteProject: (projectId: string) => Promise<void>
  duplicateProject: (projectId: string) => Promise<string>
  updateProjectMetadata: (
    updates: Partial<Pick<ProjectMetadata, 'name' | 'description' | 'tags'>>,
  ) => void
  refreshProjectList: () => Promise<void>
  updateStorageUsage: () => Promise<void>

  // Export/Import
  exportProject: (projectId?: string) => Promise<Blob>
  importProject: (file: File) => Promise<string>

  // PROJECT-002: Templates
  applyTemplate: (templateConfig: {
    aspectRatioSettings: import('../types').AspectRatioSettings
    trackCount: number
    trackNames: string[]
    trackTypes: ('a' | 'b' | 'c' | 'd')[]
    comparisonMode: import('../types').ComparisonMode
    blendMode: import('../types').BlendMode
    sliderOrientation: 'vertical' | 'horizontal'
    sliderPosition: number
  }) => Promise<void>

  // Auto-save
  triggerAutoSave: () => void
  cancelAutoSave: () => void

  // Internal
  _markUnsaved: () => void
  _captureProjectThumbnail: () => Promise<string | null>
}

// 保存と変更検知が同じ項目を使う。再生位置は復帰用に保存するが編集には数えない。
function selectTimelineEdits(state: ReturnType<typeof useTimelineStore.getState>) {
  return {
    tracks: state.tracks,
    duration: state.duration,
    zoom: state.zoom,
    playbackSpeed: state.playbackSpeed,
    loopRegion: state.loopRegion,
    frameRate: state.frameRate,
    markers: state.markers,
    snapEnabled: state.snapEnabled,
    snapThreshold: state.snapThreshold,
    rippleEnabled: state.rippleEnabled,
  }
}

function serializeTimelineState(state = useTimelineStore.getState()): string {
  return JSON.stringify({ ...selectTimelineEdits(state), currentTime: state.currentTime })
}

function selectProjectSettings(state: ReturnType<typeof useProjectStore.getState>) {
  return {
    comparisonMode: state.comparisonMode,
    blendMode: state.blendMode,
    splitLayout: state.splitLayout,
    sliderPosition: state.sliderPosition,
    sliderOrientation: state.sliderOrientation,
    hideSlider: state.hideSlider,
    aspectRatioSettings: state.aspectRatioSettings,
    webglComparisonSettings: state.webglComparisonSettings,
    scopesSettings: state.scopesSettings,
    quadViewSettings: state.quadViewSettings,
    radialLoupeSettings: state.radialLoupeSettings,
    gridTileSettings: state.gridTileSettings,
    pixelGridSettings: state.pixelGridSettings,
    morphologicalSettings: state.morphologicalSettings,
    exportSettings: state.exportSettings,
  }
}

function serializeProjectSettings(): string {
  return JSON.stringify(selectProjectSettings(useProjectStore.getState()))
}

// KEYFRAME-001: Serialize keyframe data for storage
// Map doesn't serialize to JSON, so we convert to array of tuples
function serializeKeyframeData(): string {
  const state = useKeyframeStore.getState()
  const entries = Array.from(state.clipKeyframes.entries())
  return JSON.stringify(entries)
}

function selectMediaManifestEntry(f: MediaFile): MediaManifestEntry {
  return {
    id: f.id,
    name: f.name,
    reference: f.reference,
    type: f.type,
    duration: f.duration,
    width: f.width,
    height: f.height,
    waveformPeaks: f.waveformPeaks,
    // MEDIA-012: Include status (stored files should always be 'ready')
    status: f.status || 'ready',
  }
}

function captureProject(metadata: ProjectMetadata) {
  const files = useMediaStore.getState().files
  const projectRecord: ProjectRecord = {
    ...metadata,
    createdAt: metadata.createdAt.getTime(),
    updatedAt: Date.now(),
    timelineState: serializeTimelineState(),
    projectSettings: serializeProjectSettings(),
    keyframeData: serializeKeyframeData(),
    mediaManifest: files.map(selectMediaManifestEntry),
  }
  const mediaBlobs = new Map<string, Blob>()
  for (const file of files) {
    if (file.file && !file.reference) mediaBlobs.set(file.id, file.file)
  }
  return { projectRecord, mediaBlobs }
}

async function projectForCopy(id: string, { currentProjectId, projectMetadata }: PersistenceStore) {
  if (id === currentProjectId) {
    if (!projectMetadata) throw new Error('No active project')
    return captureProject(projectMetadata)
  }
  const projectRecord = await getProject(id)
  if (!projectRecord) throw new Error('Project not found')
  return { projectRecord, mediaBlobs: await getProjectMediaBlobs(id) }
}

function samePersistedMedia(files: MediaFile[], previous: MediaFile[]): boolean {
  return (
    files === previous ||
    (files.length === previous.length &&
      files.every(
        (file, index) =>
          file === previous[index] ||
          (file.file === previous[index].file &&
            shallow(selectMediaManifestEntry(file), selectMediaManifestEntry(previous[index]))),
      ))
  )
}

function selectMetadataEdits(metadata: ProjectMetadata | null) {
  return { name: metadata?.name, description: metadata?.description, tags: metadata?.tags }
}

let persistenceWriteQueue = Promise.resolve()
const deletingProjectIds = new Set<string>()
const projectWriteEpochs = new Map<string, number>()
let saveSequence = 0
const lastPersistedSequences = new Map<string, number>()

function getProjectWriteEpoch(projectId: string): number {
  return projectWriteEpochs.get(projectId) ?? 0
}

function invalidateProjectWrites(projectId: string): void {
  projectWriteEpochs.set(projectId, getProjectWriteEpoch(projectId) + 1)
}

function enqueuePersistenceWrite<T>(operation: () => Promise<T>): Promise<T> {
  const result = persistenceWriteQueue.then(operation, operation)
  persistenceWriteQueue = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

const switchRequests = new LatestRequestGate()
let activeSwitch: { sourceId: string | null; targetId: string } | null = null
let isApplyingProject = false

// 切替準備中の変更も、自動保存と同じ項目・参照で比較する。Blob の置換も取りこぼさない。
function editingSnapshot() {
  return {
    metadata: selectMetadataEdits(usePersistenceStore.getState().projectMetadata),
    timeline: selectTimelineEdits(useTimelineStore.getState()),
    settings: selectProjectSettings(useProjectStore.getState()),
    keyframes: useKeyframeStore.getState().clipKeyframes,
    files: useMediaStore.getState().files,
  }
}

function sameEdits(a: ReturnType<typeof editingSnapshot>, b: ReturnType<typeof editingSnapshot>) {
  return (
    shallow(a.metadata, b.metadata) &&
    shallow(a.timeline, b.timeline) &&
    shallow(a.settings, b.settings) &&
    a.keyframes === b.keyframes &&
    samePersistedMedia(a.files, b.files)
  )
}

function resetProjectSession(prepared?: PreparedProject): void {
  const oldFiles = useMediaStore.getState().files
  isApplyingProject = true
  try {
    usePlaybackStore.getState().pause()
    projectSession.advance()
    useHistoryStore.getState().clear()
    useMediaStore.setState({
      files: prepared?.files ?? [],
      selectedIds: [],
      importIssues: { unsupported: [], failed: [] },
    })
    useTimelineStore.setState({
      ...(prepared?.timeline ?? {
        ...JSON.parse(serializeTimelineState(useTimelineStore.getInitialState())),
        isPlaying: false,
        shuttleSpeed: 0,
        selectedClipId: null,
        selectedClipIds: [],
        clipboardClipId: null,
      }),
      fitOnVideoPlacement: false,
    })
    useTimelineStore.getState().clearEditError()
    useKeyframeStore.setState({
      clipKeyframes: prepared?.keyframes ?? new Map(),
      selectedKeyframeId: null,
      clipboardKeyframes: null,
    })
    if (prepared) useProjectStore.setState(prepared.settings)
    usePlaybackStore.getState().setSpeed(prepared?.timeline.playbackSpeed ?? 1)
    usePlaybackStore.getState().seek(prepared?.timeline.currentTime ?? 0)
    disposeProjectMedia(oldFiles)
  } finally {
    isApplyingProject = false
  }
}

async function switchProject(
  targetId: string,
  prepare: (isCurrent: () => boolean) => Promise<PreparedProject | null>,
  persistNew = false,
): Promise<boolean> {
  const request = switchRequests.begin()
  const sourceId = usePersistenceStore.getState().currentProjectId
  const targetEpoch = getProjectWriteEpoch(targetId)
  const isCurrent = () =>
    switchRequests.isCurrent(request) &&
    !deletingProjectIds.has(targetId) &&
    getProjectWriteEpoch(targetId) === targetEpoch
  activeSwitch = { sourceId, targetId }
  usePersistenceStore.setState({ isLoading: true, error: null })
  let prepared: PreparedProject | null = null
  try {
    const flushOutgoing = async () => {
      let snapshot = editingSnapshot()
      while (sourceId && isCurrent()) {
        if (!(await usePersistenceStore.getState().saveCurrentProject())) {
          throw new Error(usePersistenceStore.getState().error || 'Failed to save project')
        }
        if (!isCurrent()) break
        const latest = editingSnapshot()
        if (sameEdits(latest, snapshot)) break
        snapshot = latest
      }
      return snapshot
    }
    let savedSnapshot = await flushOutgoing()
    if (!isCurrent()) return false
    prepared = await prepare(isCurrent)
    if (!prepared || !isCurrent()) return false

    if (persistNew && isIndexedDBAvailable()) {
      await enqueuePersistenceWrite(async () => {
        if (isCurrent()) await saveProjectWithMedia(prepared!.record, new Map())
      })
      if (!isCurrent()) return false
    }
    // Editing remains enabled while decoding/saving. Flush again before the synchronous commit.
    while (!sameEdits(editingSnapshot(), savedSnapshot)) {
      savedSnapshot = await flushOutgoing()
      if (!isCurrent()) return false
      if (sourceId === targetId) {
        disposeProjectMedia(prepared.files)
        prepared = null
        prepared = await prepare(isCurrent)
        if (!prepared || !isCurrent()) return false
      }
    }
    if (!isCurrent()) return false
    usePersistenceStore.getState().cancelAutoSave()
    resetProjectSession(prepared)
    const record = prepared.record
    prepared = null // Ownership of these resources now belongs to the live media store.
    usePersistenceStore.setState({
      currentProjectId: targetId,
      needsProjectSelection: false,
      projectMetadata: {
        id: record.id,
        name: record.name,
        description: record.description,
        tags: record.tags,
        createdAt: new Date(record.createdAt),
        updatedAt: new Date(record.updatedAt),
        thumbnail: record.thumbnail,
      },
      saveStatus: isIndexedDBAvailable() ? 'saved' : 'error',
      lastSavedAt: isIndexedDBAvailable() ? new Date(record.updatedAt) : null,
      error: isIndexedDBAvailable() ? null : 'IndexedDB not available',
      _changeRevision: 0,
    })
    if (persistNew) {
      await usePersistenceStore.getState().refreshProjectList()
      await usePersistenceStore.getState().updateStorageUsage()
    }
    return switchRequests.isCurrent(request)
  } catch (error) {
    if (isCurrent()) {
      usePersistenceStore.setState({
        error: error instanceof Error ? error.message : 'Failed to switch project',
      })
    }
    return false
  } finally {
    if (prepared) disposeProjectMedia(prepared.files)
    if (switchRequests.isCurrent(request)) {
      activeSwitch = null
      usePersistenceStore.setState({ isLoading: false })
    }
  }
}

export const usePersistenceStore = create<PersistenceStore>((set, get) => ({
  currentProjectId: null,
  needsProjectSelection: false,
  projectMetadata: null,
  saveStatus: 'saved',
  lastSavedAt: null,
  isLoading: false,
  error: null,
  invalidProjectCount: 0,
  projects: [],
  storageUsage: { used: 0, quota: 0, percentUsed: 0 },
  isIndexedDBSupported: isIndexedDBAvailable(),
  _autoSaveTimeoutId: null,
  _autoSaveDelay: 500, // 500ms debounce
  _changeRevision: 0,

  init: async () => {
    if (!isIndexedDBAvailable()) {
      console.warn('IndexedDB is not available. Projects will not be persisted.')
      return
    }

    try {
      await initDB()
      await get().refreshProjectList()
      await get().updateStorageUsage()
    } catch (error) {
      console.error('Failed to initialize persistence:', error)
      set({ error: 'Failed to initialize project storage' })
    }
  },

  createNewProject: async (name?: string) => {
    const projectId = uuidv4()
    const now = Date.now()
    const record: ProjectRecord = {
      id: projectId,
      name: name || `Project ${new Date(now).toLocaleDateString()}`,
      description: '',
      tags: [],
      createdAt: now,
      updatedAt: now,
      thumbnail: null,
      timelineState: serializeTimelineState(useTimelineStore.getInitialState()),
      projectSettings: serializeProjectSettings(),
      mediaManifest: [],
      keyframeData: '[]',
    }
    const adopted = await switchProject(
      projectId,
      async (isCurrent) => {
        return prepareProject(record, new Map(), isCurrent)
      },
      true,
    )
    return adopted ? projectId : null
  },

  saveCurrentProject: async () => {
    const state = get()
    if (!state.currentProjectId || !state.projectMetadata) {
      console.warn('No active project to save')
      return false
    }

    if (!isIndexedDBAvailable()) {
      set({ saveStatus: 'error', error: 'IndexedDB not available' })
      return false
    }

    const projectId = state.currentProjectId
    if (deletingProjectIds.has(projectId)) return false

    state.cancelAutoSave()

    const projectWriteEpoch = getProjectWriteEpoch(projectId)
    const sequence = ++saveSequence
    const session = projectSession.capture()
    const changeRevision = state._changeRevision
    const { projectRecord, mediaBlobs } = captureProject(state.projectMetadata)
    set({ saveStatus: 'saving', error: null })

    try {
      const thumbnail = await state._captureProjectThumbnail()
      projectRecord.thumbnail = thumbnail
      const result = await enqueuePersistenceWrite(async () => {
        if (
          deletingProjectIds.has(projectId) ||
          getProjectWriteEpoch(projectId) !== projectWriteEpoch
        )
          return 'invalidated'
        // A delayed thumbnail must not let an old snapshot overwrite a newer committed save.
        if ((lastPersistedSequences.get(projectId) ?? 0) > sequence) return 'superseded'
        await saveProjectWithMedia(projectRecord, mediaBlobs)
        lastPersistedSequences.set(projectId, sequence)
        return 'saved'
      })
      if (result === 'invalidated') return false
      if (result === 'superseded') return true

      const currentState = get()
      if (
        currentState.currentProjectId !== projectId ||
        deletingProjectIds.has(projectId) ||
        !projectSession.isCurrent(session) ||
        sequence !== saveSequence
      )
        return true

      const savedAt = new Date(projectRecord.updatedAt)
      const hasNewerChanges = currentState._changeRevision !== changeRevision
      set({
        saveStatus: hasNewerChanges ? 'unsaved' : 'saved',
        lastSavedAt: savedAt,
        projectMetadata: currentState.projectMetadata
          ? {
              ...currentState.projectMetadata,
              updatedAt: savedAt,
              thumbnail,
            }
          : null,
      })

      await get().refreshProjectList()
      await get().updateStorageUsage()
      return true
    } catch (error) {
      console.error('Failed to save project:', error)
      if (
        get().currentProjectId === projectId &&
        !deletingProjectIds.has(projectId) &&
        projectSession.isCurrent(session) &&
        sequence === saveSequence &&
        (lastPersistedSequences.get(projectId) ?? 0) <= sequence
      ) {
        set({ saveStatus: 'error', error: 'Failed to save project' })
      }
      return false
    }
  },

  loadProject: async (projectId: string) => {
    if (!isIndexedDBAvailable()) {
      set({ error: 'IndexedDB not available' })
      return false
    }
    return switchProject(projectId, async (isCurrent) => {
      const record = await getProject(projectId)
      if (!isCurrent()) return null
      if (!record) throw new Error('Project not found')
      const blobs = await getProjectMediaBlobs(projectId)
      if (!isCurrent()) return null
      return prepareProject(record, blobs, isCurrent)
    })
  },

  deleteProject: async (projectId: string) => {
    if (!isIndexedDBAvailable()) {
      set({ error: 'IndexedDB not available' })
      return
    }

    if (get().currentProjectId === projectId) {
      get().cancelAutoSave()
    }

    if (activeSwitch?.sourceId === projectId || activeSwitch?.targetId === projectId) {
      switchRequests.invalidate()
      activeSwitch = null
      set({ isLoading: false })
    }
    deletingProjectIds.add(projectId)
    invalidateProjectWrites(projectId)

    try {
      await enqueuePersistenceWrite(() => deleteProjectFromDB(projectId))
      deleteReview(projectId)

      // If deleting current project, clear state only after the queued delete has committed.
      if (get().currentProjectId === projectId) {
        set({
          currentProjectId: null,
          needsProjectSelection: true,
          projectMetadata: null,
          saveStatus: 'saved',
          lastSavedAt: null,
          error: null,
        })
        resetProjectSession()
      }

      await get().refreshProjectList()
      await get().updateStorageUsage()
    } catch (error) {
      console.error('Failed to delete project:', error)
      set({
        error: 'Failed to delete project',
        ...(get().currentProjectId === projectId ? { saveStatus: 'unsaved' as const } : {}),
      })
    } finally {
      deletingProjectIds.delete(projectId)
    }
  },

  duplicateProject: async (projectId: string) => {
    if (!isIndexedDBAvailable()) {
      throw new Error('IndexedDB not available')
    }

    const { projectRecord: original, mediaBlobs } = await projectForCopy(projectId, get())

    // Create new project with duplicated data
    const newId = uuidv4()
    const now = Date.now()

    const duplicateRecord: ProjectRecord = {
      ...original,
      id: newId,
      name: `${original.name} (Copy)`,
      createdAt: now,
      updatedAt: now,
    }

    await enqueuePersistenceWrite(() => saveProjectWithMedia(duplicateRecord, mediaBlobs))

    await get().refreshProjectList()
    return newId
  },

  updateProjectMetadata: (updates) => {
    const state = get()
    if (!state.projectMetadata) return

    const metadata = { ...state.projectMetadata, ...updates }
    if (shallow(selectMetadataEdits(metadata), selectMetadataEdits(state.projectMetadata))) return
    set({ projectMetadata: metadata })
    state.triggerAutoSave()
  },

  refreshProjectList: async () => {
    if (!isIndexedDBAvailable()) return

    try {
      const records = await getAllProjects()
      const projects: ProjectMetadata[] = records
        .filter(
          (r) =>
            hasProjectDetails(r) &&
            typeof r.id === 'string' &&
            Number.isFinite(r.createdAt) &&
            Number.isFinite(r.updatedAt),
        )
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((r) => ({
          id: r.id,
          name: r.name,
          description: r.description,
          tags: r.tags,
          createdAt: new Date(r.createdAt),
          updatedAt: new Date(r.updatedAt),
          thumbnail: r.thumbnail,
        }))
      set({ projects, invalidProjectCount: records.length - projects.length })
    } catch (error) {
      console.error('Failed to refresh project list:', error)
    }
  },

  updateStorageUsage: async () => {
    const usage = await estimateStorageUsage()
    set({ storageUsage: usage })
  },

  exportProject: async (projectId?: string) => {
    const id = projectId || get().currentProjectId
    if (!id) {
      throw new Error('No project to export')
    }

    const { projectRecord, mediaBlobs } = await projectForCopy(id, get())

    // Build export package
    const exportData = {
      version: projectRecord.mediaManifest.some((entry) => entry.reference) ? 2 : 1,
      exportedAt: Date.now(),
      project: {
        ...projectRecord,
        mediaManifest: projectRecord.mediaManifest.map((entry) => ({
          ...entry,
          reference: entry.reference ? { ...entry.reference, handle: undefined } : undefined,
        })),
      },
      mediaFiles: [] as Array<{ id: string; name: string; type: string; data: string }>,
    }

    // Convert media blobs to base64
    for (const entry of projectRecord.mediaManifest) {
      const blob = mediaBlobs.get(entry.id)
      if (blob) {
        const base64 = await blobToBase64(blob)
        exportData.mediaFiles.push({
          id: entry.id,
          name: entry.name,
          type: blob.type,
          data: base64,
        })
      }
    }

    // Create JSON blob
    const json = JSON.stringify(exportData)
    return new Blob([json], { type: 'application/json' })
  },

  importProject: async (file: File) => {
    const exportData = parseProjectFile(await file.text())

    // Create new project ID
    const newId = uuidv4()
    const now = Date.now()

    const projectRecord: ProjectRecord = {
      ...exportData.project,
      id: newId,
      createdAt: now,
      updatedAt: now,
    }

    const mediaBlobs = new Map<string, Blob>()
    for (const mediaFile of exportData.mediaFiles) {
      mediaBlobs.set(mediaFile.id, base64ToBlob(mediaFile.data, mediaFile.type))
    }
    await enqueuePersistenceWrite(() => saveProjectWithMedia(projectRecord, mediaBlobs))

    await get().refreshProjectList()
    return newId
  },

  // PROJECT-002: Apply template to current project
  applyTemplate: async (templateConfig) => {
    // Apply to project store
    useProjectStore.setState({
      aspectRatioSettings: templateConfig.aspectRatioSettings,
      comparisonMode: templateConfig.comparisonMode,
      blendMode: templateConfig.blendMode,
      sliderOrientation: templateConfig.sliderOrientation,
      sliderPosition: templateConfig.sliderPosition,
    })

    // Update timeline tracks if needed
    const currentTracks = useTimelineStore.getState().tracks
    const newTracks = templateConfig.trackTypes.map((type, index) => {
      const existingTrack = currentTracks[index]
      return {
        id: existingTrack?.id || `track-${type}`,
        name: templateConfig.trackNames[index] || `Track ${type.toUpperCase()}`,
        type,
        acceptedTypes: ['video', 'image'] as TimelineTrack['acceptedTypes'],
        clips: existingTrack?.clips || [],
        muted: existingTrack?.muted || false,
        locked: existingTrack?.locked || false,
      }
    })

    useTimelineStore.setState({ tracks: newTracks as any })
  },

  triggerAutoSave: () => {
    const state = get()
    if (!state.currentProjectId || isApplyingProject) return

    if (state._autoSaveTimeoutId) {
      clearTimeout(state._autoSaveTimeoutId)
    }

    set({
      saveStatus: 'unsaved',
      _changeRevision: state._changeRevision + 1,
    })

    const timeoutId = setTimeout(() => {
      set({ _autoSaveTimeoutId: null })
      void get().saveCurrentProject()
    }, state._autoSaveDelay)

    set({ _autoSaveTimeoutId: timeoutId })
  },

  cancelAutoSave: () => {
    const state = get()
    if (state._autoSaveTimeoutId) {
      clearTimeout(state._autoSaveTimeoutId)
      set({ _autoSaveTimeoutId: null })
    }
  },

  _markUnsaved: () => {
    get().triggerAutoSave()
  },

  _captureProjectThumbnail: async () => {
    // Try to capture a thumbnail from the comparison view
    try {
      const canvas = document.querySelector('.comparison-canvas') as HTMLCanvasElement
      if (canvas) {
        // Create a smaller thumbnail
        const thumbCanvas = document.createElement('canvas')
        thumbCanvas.width = 320
        thumbCanvas.height = 180
        const ctx = thumbCanvas.getContext('2d')
        if (ctx) {
          ctx.drawImage(canvas, 0, 0, thumbCanvas.width, thumbCanvas.height)
          return thumbCanvas.toDataURL('image/jpeg', 0.7)
        }
      }
    } catch {
      // Fallback: no thumbnail
    }
    return null
  },
}))

// Helper: Convert blob to base64
async function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onloadend = () => resolve(reader.result as string)
    reader.onerror = reject
    reader.readAsDataURL(blob)
  })
}

// Helper: Convert base64 to blob
function base64ToBlob(base64: string, mimeType: string): Blob {
  // Handle data URLs
  const base64Data = base64.startsWith('data:') ? base64.slice(base64.indexOf(',') + 1) : base64
  const byteCharacters = atob(base64Data)
  // 空白や本体のない data URL も atob は空文字列として受理する。
  if (byteCharacters.length === 0) throw new Error('Missing embedded media data')
  const byteNumbers = new Array(byteCharacters.length)
  for (let i = 0; i < byteCharacters.length; i++) {
    byteNumbers[i] = byteCharacters.charCodeAt(i)
  }
  const byteArray = new Uint8Array(byteNumbers)
  return new Blob([byteArray], { type: mimeType })
}

// 参照・プリミティブ値だけを比較し、再生やポインター更新ごとに JSON 化しない。
useTimelineStore.subscribe((state, prevState) => {
  if (!shallow(selectTimelineEdits(state), selectTimelineEdits(prevState))) {
    usePersistenceStore.getState()._markUnsaved()
  }
})

useProjectStore.subscribe((state, prevState) => {
  if (!shallow(selectProjectSettings(state), selectProjectSettings(prevState))) {
    usePersistenceStore.getState()._markUnsaved()
  }
})

useMediaStore.subscribe((state, prevState) => {
  if (!samePersistedMedia(state.files, prevState.files)) {
    usePersistenceStore.getState()._markUnsaved()
  }
})

useKeyframeStore.subscribe((state, prevState) => {
  if (state.clipKeyframes !== prevState.clipKeyframes) {
    usePersistenceStore.getState()._markUnsaved()
  }
})
