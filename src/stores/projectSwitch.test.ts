import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ProjectRecord } from '../lib/indexedDB'

const db = vi.hoisted(() => ({
  records: new Map<string, ProjectRecord>(),
  blobs: new Map<string, Map<string, Blob>>(),
  save: vi.fn<(record: ProjectRecord, blobs: ReadonlyMap<string, Blob>) => Promise<void>>(),
  read: vi.fn<(id: string) => Promise<ProjectRecord | null>>(),
  remove: vi.fn<(id: string) => Promise<void>>(),
}))
vi.mock('../lib/indexedDB', () => ({
  isIndexedDBAvailable: () => true,
  initDB: async () => ({}),
  saveProjectWithMedia: db.save,
  getProject: db.read,
  getProjectMediaBlobs: async (id: string) => db.blobs.get(id) ?? new Map(),
  getAllProjects: async () => [...db.records.values()],
  deleteProject: db.remove,
  estimateStorageUsage: async () => ({ used: 0, quota: 0, percentUsed: 0 }),
}))

import { useHistoryStore as history } from './historyStore'
import { useKeyframeStore as keyframes } from './keyframeStore'
import { useMediaStore as media } from './mediaStore'
import { usePersistenceStore as persistence } from './persistenceStore'
import { usePlaybackStore as playback } from './playbackStore'
import { useProjectStore as project } from './projectStore'
import { useTimelineStore as timeline } from './timelineStore'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

class TestImage {
  naturalWidth = 16
  naturalHeight = 16
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  set src(url: string) {
    if (!url) return
    const control = imageControls.get(url)
    if (control) control(this)
    else queueMicrotask(() => this.onload?.())
  }
}
const imageControls = new Map<string, (image: TestImage) => void>()
const revoked = vi.fn<(url: string) => void>()
const cancelFrame = vi.fn<(id: number) => void>()

function storedProject(id: string, fileNames = [`${id}.png`]): ProjectRecord {
  const initial = timeline.getInitialState()
  const record: ProjectRecord = {
    id,
    name: id,
    description: '',
    tags: [],
    createdAt: 1,
    updatedAt: 1,
    thumbnail: null,
    mediaManifest: fileNames.map((name, index) => ({
      id: `${id}-media-${index}`,
      name,
      type: 'image',
    })),
    timelineState: JSON.stringify({
      ...initial,
      tracks: initial.tracks.map((track, index) => ({
        ...track,
        clips:
          index === 0 && fileNames.length
            ? [
                {
                  id: `${id}-clip`,
                  mediaId: `${id}-media-0`,
                  trackId: track.id,
                  startTime: 0,
                  endTime: 10,
                  inPoint: 0,
                  outPoint: 10,
                },
              ]
            : [],
      })),
    }),
    projectSettings: JSON.stringify(project.getInitialState()),
    keyframeData: '[]',
  }
  db.records.set(id, record)
  db.blobs.set(
    id,
    new Map(
      record.mediaManifest.map((entry) => [entry.id, new Blob(['image'], { type: 'image/png' })]),
    ),
  )
  return record
}

function clips() {
  return timeline.getState().tracks.flatMap((track) => track.clips)
}

async function openA() {
  storedProject('A')
  expect(await persistence.getState().loadProject('A')).toBe(true)
  db.save.mockClear()
  revoked.mockClear()
}

function editA() {
  history.getState().pushState()
  timeline.getState().updateClip('A-clip', { endTime: 8 })
  timeline.getState().selectClip('A-clip')
  timeline.getState().copyClip('A-clip')
  media.getState().selectFile('A-media-0')
  keyframes.getState().addKeyframeToClip('A-clip', 'opacity', 0, 0.5)
  const firstKeyframe = keyframes.getState().clipKeyframes.get('A-clip')!.tracks[0].keyframes[0]
  keyframes.setState({ selectedKeyframeId: firstKeyframe.id, clipboardKeyframes: [firstKeyframe] })
  persistence.getState().updateProjectMetadata({ name: 'Edited A' })
}

beforeEach(() => {
  vi.resetAllMocks()
  db.records.clear()
  db.blobs.clear()
  imageControls.clear()
  db.save.mockImplementation(async (record, blobs) => {
    db.records.set(record.id, structuredClone(record))
    db.blobs.set(record.id, new Map(blobs))
  })
  db.read.mockImplementation(async (id) => structuredClone(db.records.get(id) ?? null))
  db.remove.mockImplementation(async (id) => {
    db.records.delete(id)
    db.blobs.delete(id)
  })
  vi.stubGlobal('window', { dispatchEvent: vi.fn<(event: unknown) => void>() })
  vi.stubGlobal('requestAnimationFrame', () => 7)
  vi.stubGlobal('cancelAnimationFrame', cancelFrame)
  vi.stubGlobal(
    'CustomEvent',
    class {
      type: string
      detail: unknown
      constructor(type: string, init: { detail: unknown }) {
        this.type = type
        this.detail = init.detail
      }
    },
  )
  vi.stubGlobal('Image', TestImage)
  vi.stubGlobal('document', {
    createElement: () => ({
      getContext: () => ({ drawImage: vi.fn<() => void>() }),
      toDataURL: () => 'thumbnail',
    }),
  })
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => `blob:${(blob as File).name}`)
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revoked)
  persistence.getState().cancelAutoSave()
  persistence.setState({
    ...persistence.getInitialState(),
    _autoSaveDelay: 60_000,
    _captureProjectThumbnail: async () => null,
  })
  playback.setState(playback.getInitialState())
  timeline.setState(timeline.getInitialState())
  media.setState(media.getInitialState())
  project.setState(project.getInitialState())
  keyframes.setState(keyframes.getInitialState())
  history.getState().clear()
})

afterEach(() => {
  persistence.getState().cancelAutoSave()
  playback.getState().pause()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('transactional project switching', () => {
  it('不完全なファイルを保存せず、現在の編集と履歴を維持して再試行できる', async () => {
    await openA()
    editA()
    const record = {
      ...db.records.get('A')!,
      timelineState: JSON.stringify({ tracks: timeline.getInitialState().tracks }),
      mediaManifest: [],
      projectSettings: '{}',
      keyframeData: '{',
    }
    const file = (project: unknown, version = 1, mediaFiles: unknown[] = []) =>
      new File([JSON.stringify({ version, project, mediaFiles })], 'import.dualview')
    const embedded = (data: string) =>
      file(db.records.get('A'), 1, [{ id: 'A-media-0', type: 'image/png', data }])
    const defaults = project.getInitialState()
    const withSettings = (settings: object) =>
      file({ ...record, projectSettings: JSON.stringify(settings) })
    const withTimeline = (changes: object) =>
      file({
        ...record,
        timelineState: JSON.stringify({ tracks: timeline.getInitialState().tracks, ...changes }),
      })
    const reference = {
      id: 'source',
      name: 'ref.png',
      type: 'image',
      width: 32,
      height: 16,
      reference: { name: 'ref.png', size: 2048, lastModified: 1, type: 'image/png' },
    }
    const withReference = (changes: object) =>
      file({ ...record, mediaManifest: [{ ...reference, ...changes }] }, 2)
    const track = timeline.getInitialState().tracks[0]
    const withClip = (changes: object) => {
      const clip = {
        id: 'clip',
        mediaId: reference.id,
        trackId: track.id,
        startTime: 0,
        endTime: 2,
        inPoint: 0,
        outPoint: 2,
        ...changes,
      }
      return file(
        {
          ...record,
          mediaManifest: [reference],
          timelineState: JSON.stringify({ tracks: [{ ...track, clips: [clip] }] }),
        },
        2,
      )
    }
    const grid = { ...defaults.gridTileSettings, animated: false }
    const { importProject } = persistence.getState()
    for (const [bad, reason] of [
      [new File(['{'], 'invalid.dualview'), /JSON/],
      [file({ ...record, name: null }), /name/],
      [file({ ...record, description: 0 }), /description/],
      [file({ ...record, tags: [1] }), /tags/],
      [file({ ...record, mediaManifest: {} }), /manifest/],
      [file(db.records.get('A')), /missing embedded/i],
      [embedded(''), /missing embedded media data/i],
      [embedded('  '), /missing embedded media data/i],
      [embedded('data:image/png;base64,'), /missing embedded media data/i],
      [file({ ...db.records.get('A'), mediaManifest: [] }), /timeline/],
      [file({ ...record, mediaManifest: [reference, reference] }, 2), /duplicate media/i],
      [withReference({ width: {} }), /manifest/],
      [withReference({ height: {} }), /manifest/],
      [withReference({ duration: '1' }), /manifest/],
      [withReference({ waveformPeaks: [0, {}] }), /manifest/],
      [
        new File([JSON.stringify({ version: 2, project: record, mediaFiles: {} })], 'bad.dualview'),
        /embedded/,
      ],
      [file({ ...record, projectSettings: 'null' }), /settings/],
      [withSettings({ comparisonMode: 'blend', blendMode: {} }), /blend/],
      [withSettings({ exportSettings: { format: 'gif', gifPreset: 'unknown' } }), /export/],
      [withSettings({ exportSettings: { format: 'unknown' } }), /export/],
      [withSettings({ webglComparisonSettings: { webglZoom: 0 } }), /WebGL/],
      [withSettings({ webglComparisonSettings: { roi: { x: 0, y: 0 } } }), /WebGL/],
      [withSettings({ radialLoupeSettings: { lockedPosition: { x: 5 } } }), /loupe/],
      [withTimeline({ markers: [{ time: 1, label: 'Marker' }] }), /timeline/],
      [withClip({ trackId: 'other' }), /timeline/],
      [withClip({ inPoint: undefined }), /timeline/],
      [withClip({ outPoint: undefined }), /timeline/],
      [
        withSettings({ exportSettings: { ...defaults.exportSettings, sliderPosition: {} } }),
        /export/,
      ],
      [withSettings({ exportSettings: { ...defaults.exportSettings, videoLoops: {} } }), /export/],
      [
        withSettings({ exportSettings: { ...defaults.exportSettings, sweepsPerLoop: {} } }),
        /export/,
      ],
      [
        withSettings({ quadViewSettings: { ...defaults.quadViewSettings, expandedQuadrant: 4 } }),
        /quad/,
      ],
      [
        withSettings({ quadViewSettings: { ...defaults.quadViewSettings, expandedQuadrant: 1.5 } }),
        /quad/,
      ],
      [
        withSettings({
          aspectRatioSettings: {
            preset: '16:9',
            resolutionPreset: 'custom',
            customResolutionWidth: {},
            customResolutionHeight: 16,
          },
        }),
        /resolution/,
      ],
      [
        withSettings({
          exportSettings: { format: 'webm', sweepStyle: 'spotlight', spotlightSpeed: {} },
        }),
        /export/,
      ],
      [
        withSettings({ radialLoupeSettings: { ...defaults.radialLoupeSettings, radius: -1 } }),
        /loupe/,
      ],
      [
        withSettings({
          radialLoupeSettings: { ...defaults.radialLoupeSettings, magnification: 0 },
        }),
        /loupe/,
      ],
      [withSettings({ comparisonMode: 'quad', quadViewSettings: {} }), /quad/],
      [
        withSettings({ comparisonMode: 'morphological', morphologicalSettings: {} }),
        /morphological/,
      ],
      [withSettings({ gridTileSettings: { ...grid, tileSize: 0 } }), /tile/],
      [withSettings({ gridTileSettings: { ...grid, tileSize: 257 } }), /tile/],
      [withSettings({ gridTileSettings: { ...grid, animationSpeed: undefined } }), /speed/],
      [withSettings({ gridTileSettings: { ...grid, animationSpeed: {} } }), /speed/],
      [
        withSettings({ radialLoupeSettings: { ...defaults.radialLoupeSettings, radius: {} } }),
        /loupe/,
      ],
      [
        withSettings({
          radialLoupeSettings: { ...defaults.radialLoupeSettings, magnification: {} },
        }),
        /loupe/,
      ],
      [
        withSettings({
          webglComparisonSettings: { ...defaults.webglComparisonSettings, amplification: {} },
        }),
        /WebGL/,
      ],
      [
        withSettings({
          webglComparisonSettings: { ...defaults.webglComparisonSettings, mode: {} },
        }),
        /WebGL/,
      ],
      [
        withSettings({ pixelGridSettings: { ...defaults.pixelGridSettings, gridColor: {} } }),
        /color/,
      ],
      [
        withSettings({ scopesSettings: { ...defaults.scopesSettings, scopeSource: undefined } }),
        /source/,
      ],
      [withSettings({ aspectRatioSettings: {} }), /aspect ratio/],
      [withTimeline({ zoom: {} }), /zoom/],
      [withTimeline({ zoom: 0 }), /zoom/],
      [withTimeline({ zoom: -1 }), /zoom/],
      [withTimeline({ loopRegion: { inPoint: {}, outPoint: 5 } }), /playback/],
      [
        file({
          ...record,
          timelineState: JSON.stringify({
            tracks: [{ ...timeline.getInitialState().tracks[0], name: {} }],
          }),
        }),
        /timeline/,
      ],
      [file({ ...record, timelineState: '{"tracks":[{}]}' }), /timeline/],
    ] as const) {
      await expect(importProject(bad)).rejects.toThrow(reason)
    }
    expect(db.save).not.toHaveBeenCalled()
    expect([...db.records.keys()]).toEqual(['A'])
    expect(persistence.getState().currentProjectId).toBe('A')
    expect(clips()[0].endTime).toBe(8)
    expect(history.getState().canUndo()).toBe(true)
    const legacy = await importProject(
      withSettings({
        exportSettings: { format: 'webm', sweepStyle: 'horizontal', videoLoops: 2 },
        quadViewSettings: { sources: [null, null, null, null] },
        webglComparisonSettings: { amplification: 2 },
      }),
    )
    expect(await persistence.getState().loadProject(legacy)).toBe(true)
    expect(keyframes.getState().clipKeyframes.size).toBe(0)
    expect(timeline.getState().zoom).toBe(1)
    expect(project.getState().blendMode).toBe('difference')
    expect(project.getState().gridTileSettings.animationSpeed).toBe(1)
    expect(project.getState().radialLoupeSettings.radius).toBe(150)
    expect(project.getState().quadViewSettings.expandedQuadrant).toBeNull()
    expect(project.getState().webglComparisonSettings.mode).toBe('diff-perceptual')
    expect(project.getState().webglComparisonSettings.amplification).toBe(2)
    project.getState().setExportSettings({ sweepStyle: 'spotlight' })
    expect(project.getState().exportSettings).toMatchObject({
      spotlightSpeed: 1,
      sliderPosition: 50,
      videoLoops: 2,
      sweepsPerLoop: 1,
    })
    const settings = {
      quadViewSettings: { ...defaults.quadViewSettings, expandedQuadrant: 3 },
      blendMode: 'multiply',
      radialLoupeSettings: { ...defaults.radialLoupeSettings, radius: 50, magnification: 6 },
      webglComparisonSettings: { ...defaults.webglComparisonSettings, amplification: 3 },
      gridTileSettings: { ...grid, tileSize: 8, animationSpeed: 1.5 },
      morphologicalSettings: { ...defaults.morphologicalSettings, operations: ['erosion'] },
    }
    const current = await importProject(
      file(
        {
          ...record,
          projectSettings: JSON.stringify(settings),
          timelineState: JSON.stringify({ tracks: timeline.getInitialState().tracks, zoom: 2 }),
          mediaManifest: [reference],
        },
        2,
      ),
    )
    expect(await persistence.getState().loadProject(current)).toBe(true)
    expect(timeline.getState().zoom).toBe(2)
    expect(project.getState().blendMode).toBe('multiply')
    expect(project.getState().quadViewSettings.expandedQuadrant).toBe(3)
    expect(project.getState().radialLoupeSettings.radius).toBe(50)
    expect(media.getState().files[0]).toMatchObject({ width: 32, height: 16, needsRelink: true })
    expect(project.getState().gridTileSettings.tileSize).toBe(8)
    expect(project.getState().gridTileSettings.animationSpeed).toBe(1.5)
    expect(project.getState().radialLoupeSettings.magnification).toBe(6)
    expect(project.getState().webglComparisonSettings.amplification).toBe(3)
    expect(project.getState().morphologicalSettings.operations).toEqual(['erosion'])
  })

  it('restores saved time and speed without carrying reverse playback into the loaded session', async () => {
    await openA()
    const b = storedProject('B')
    b.timelineState = JSON.stringify({
      ...JSON.parse(b.timelineState),
      currentTime: 4,
      playbackSpeed: 2,
    })
    playback.getState().seek(3)
    timeline.getState().shuttleBackward()
    timeline.getState().shuttleBackward()
    expect(playback.getState().playbackDirection).toBe(-1)
    const revision = playback.getState().seekRevision
    expect(await persistence.getState().loadProject('B')).toBe(true)
    expect(playback.getState()).toMatchObject({
      currentTime: 4,
      playbackSpeed: 2,
      playbackDirection: 1,
      isPlaying: false,
      isShuttling: false,
    })
    expect(playback.getState().seekRevision).toBeGreaterThan(revision)
    expect(timeline.getState()).toMatchObject({ currentTime: 4, playbackSpeed: 2, shuttleSpeed: 0 })
    await persistence.getState().saveCurrentProject()
    const saved = JSON.parse(db.records.get('B')!.timelineState)
    expect(saved.currentTime).toBe(4)
    expect(saved.playbackSpeed).toBe(2)
    expect(saved.playbackDirection).toBeUndefined()
  })

  it.each(['new', 'load'])(
    'saves outgoing edits before %s and isolates all session state',
    async (operation) => {
      await openA()
      storedProject('B')
      editA()
      playback.getState().setSpeed(2)
      playback.getState().seek(3)
      playback.getState().play()
      timeline.setState({ shuttleSpeed: -2 })
      const result =
        operation === 'new'
          ? await persistence.getState().createNewProject('B')
          : await persistence.getState().loadProject('B')
      expect(result).toBeTruthy()
      const savedA = db.records.get('A')!
      expect(savedA.name).toBe('Edited A')
      expect(JSON.parse(savedA.timelineState).tracks[0].clips[0].endTime).toBe(8)
      expect(JSON.parse(savedA.keyframeData!)).toHaveLength(1)
      expect(revoked).toHaveBeenCalledWith('blob:A.png')
      expect(history.getState().canUndo()).toBe(false)
      expect(history.getState().canRedo()).toBe(false)
      const expectedClips = clips()
      history.getState().undo()
      history.getState().redo()
      expect(clips()).toEqual(expectedClips)
      expect(timeline.getState()).toMatchObject({
        selectedClipId: null,
        selectedClipIds: [],
        clipboardClipId: null,
        shuttleSpeed: 0,
        isPlaying: false,
      })
      expect(media.getState().selectedIds).toEqual([])
      expect(keyframes.getState()).toMatchObject({
        selectedKeyframeId: null,
        clipboardKeyframes: null,
      })
      expect(playback.getState()).toMatchObject({
        isPlaying: false,
        currentTime: 0,
        playbackSpeed: 1,
        _animationFrameId: null,
      })
      expect(cancelFrame).toHaveBeenCalledWith(7)
    },
  )

  it.each(['new', 'load'])(
    'retains edits, resources and history after outgoing save failure on %s, then retries',
    async (operation) => {
      await openA()
      storedProject('B')
      editA()
      const oldFiles = media.getState().files
      const oldTracks = timeline.getState().tracks
      db.save.mockRejectedValueOnce(new Error('quota exceeded'))
      const switchNow = () =>
        operation === 'new'
          ? persistence.getState().createNewProject('B')
          : persistence.getState().loadProject('B')
      expect(await switchNow()).toBeFalsy()
      expect(persistence.getState()).toMatchObject({
        currentProjectId: 'A',
        isLoading: false,
        saveStatus: 'error',
      })
      expect(persistence.getState().error).toBeTruthy()
      expect(media.getState().files).toBe(oldFiles)
      expect(timeline.getState().tracks).toBe(oldTracks)
      expect(history.getState().canUndo()).toBe(true)
      expect(revoked).not.toHaveBeenCalled()
      expect(await switchNow()).toBeTruthy()
      expect(db.records.get('A')!.name).toBe('Edited A')
    },
  )

  it.each(
    ['new', 'load'].flatMap((operation) =>
      ['import', 'retry'].map((work) => ({ operation, work })),
    ),
  )(
    'invalidates pending $work when $operation adopts a different session',
    async ({ operation, work }) => {
      await openA()
      storedProject('B')
      let pendingImage: TestImage | undefined
      imageControls.set('blob:pending.png', (image) => {
        pendingImage = image
      })
      let pending: Promise<unknown> = media
        .getState()
        .addFile(new File(['image'], 'pending.png', { type: 'image/png' }))
      await vi.waitFor(() => expect(pendingImage).toBeDefined())
      const pendingId = media.getState().files.find((file) => file.name === 'pending.png')!.id
      if (work === 'retry') {
        const failed = pending.catch(() => undefined)
        pendingImage!.onerror!()
        await failed
        pending = media.getState().retryProcessing(pendingId)
      }
      const staleLoad = pendingImage!.onload!
      expect(
        await (operation === 'new'
          ? persistence.getState().createNewProject('B')
          : persistence.getState().loadProject('B')),
      ).toBeTruthy()
      await pending
      staleLoad()
      expect(media.getState().getFile(pendingId)).toBeUndefined()
      expect(clips().some((clip) => clip.mediaId === pendingId)).toBe(false)
      expect(pendingImage!.onload).toBeNull()
      expect(revoked).toHaveBeenCalledWith('blob:pending.png')
      expect(persistence.getState().currentProjectId).not.toBe('A')
    },
  )

  it('does not replace the active project when saving the initial new project fails', async () => {
    await openA()
    db.save
      .mockImplementationOnce(async (record) => {
        db.records.set(record.id, record)
      })
      .mockRejectedValueOnce(new Error('new project write failed'))
    expect(await persistence.getState().createNewProject('B')).toBeNull()
    expect(persistence.getState()).toMatchObject({
      currentProjectId: 'A',
      error: 'new project write failed',
      isLoading: false,
    })
    expect(media.getState().files[0].id).toBe('A-media-0')
    expect(revoked).not.toHaveBeenCalled()
  })

  it.each(['read', 'parse', 'decode'])(
    'preserves the active project on %s failure and releases only prepared media',
    async (failure) => {
      await openA()
      editA()
      const b = storedProject('B', ['first.png', 'broken.png'])
      if (failure === 'read') db.read.mockRejectedValueOnce(new Error('read failed'))
      if (failure === 'parse') b.timelineState = '{'
      if (failure === 'decode')
        imageControls.set('blob:broken.png', (image) => queueMicrotask(() => image.onerror?.()))
      const oldFiles = media.getState().files
      const oldTracks = timeline.getState().tracks
      expect(await persistence.getState().loadProject('B')).toBe(false)
      expect(persistence.getState()).toMatchObject({ currentProjectId: 'A', isLoading: false })
      expect(persistence.getState().error).toBeTruthy()
      expect(media.getState().files).toBe(oldFiles)
      expect(timeline.getState().tracks).toBe(oldTracks)
      expect(history.getState().canUndo()).toBe(true)
      expect(revoked).not.toHaveBeenCalledWith('blob:A.png')
      expect(revoked.mock.calls.map(([url]) => url).sort()).toEqual(
        failure === 'decode' ? ['blob:broken.png', 'blob:first.png'] : [],
      )
      storedProject('B')
      expect(await persistence.getState().loadProject('B')).toBe(true)
    },
  )

  it.each(['load', 'new'])(
    'disposes a stale decode when a newer %s has already succeeded',
    async (latest) => {
      await openA()
      storedProject('B')
      storedProject('C')
      let pendingImage: TestImage | undefined
      imageControls.set('blob:B.png', (image) => {
        pendingImage = image
      })
      const slow = persistence.getState().loadProject('B')
      await vi.waitFor(() => expect(pendingImage).toBeDefined())
      const newest =
        latest === 'load'
          ? await persistence.getState().loadProject('C')
          : await persistence.getState().createNewProject('C')
      expect(newest).toBeTruthy()
      const newestId = persistence.getState().currentProjectId
      pendingImage!.onload?.()
      expect(await slow).toBe(false)
      expect(persistence.getState()).toMatchObject({
        currentProjectId: newestId,
        isLoading: false,
        error: null,
      })
      expect(revoked).toHaveBeenCalledWith('blob:B.png')
      expect(media.getState().files.some((file) => file.id.startsWith('B-'))).toBe(false)
    },
  )

  it('never adopts an older request when the latest request fails', async () => {
    await openA()
    const pending = deferred<ProjectRecord | null>()
    const b = storedProject('B')
    db.read.mockImplementationOnce(() => pending.promise)
    const slow = persistence.getState().loadProject('B')
    await vi.waitFor(() => expect(db.read).toHaveBeenCalledWith('B'))
    expect(await persistence.getState().loadProject('missing')).toBe(false)
    pending.resolve(b)
    expect(await slow).toBe(false)
    expect(persistence.getState()).toMatchObject({
      currentProjectId: 'A',
      error: 'Project not found',
    })
    expect(media.getState().files[0].id).toBe('A-media-0')
  })

  it('tracks and flushes edits made while the destination is decoding', async () => {
    await openA()
    storedProject('B')
    let pendingImage: TestImage | undefined
    imageControls.set('blob:B.png', (image) => {
      pendingImage = image
    })
    const loading = persistence.getState().loadProject('B')
    await vi.waitFor(() => expect(pendingImage).toBeDefined())
    editA()
    expect(persistence.getState().saveStatus).toBe('unsaved')
    pendingImage!.onload?.()
    expect(await loading).toBe(true)
    expect(db.records.get('A')!.name).toBe('Edited A')
    expect(JSON.parse(db.records.get('A')!.timelineState).tracks[0].clips[0].endTime).toBe(8)
  })

  it('flushes a same-metadata File replacement made while the destination is decoding', async () => {
    await openA()
    storedProject('B')
    let pendingImage: TestImage | undefined
    imageControls.set('blob:B.png', (image) => {
      pendingImage = image
    })
    const loading = persistence.getState().loadProject('B')
    await vi.waitFor(() => expect(pendingImage).toBeDefined())
    const replacement = new File(['replacement bytes'], 'A.png', { type: 'image/png' })
    media.setState({
      files: media.getState().files.map((file) => ({ ...file, file: replacement })),
    })
    expect(persistence.getState().saveStatus).toBe('unsaved')
    pendingImage!.onload?.()
    expect(await loading).toBe(true)
    expect(await db.blobs.get('A')!.get('A-media-0')!.text()).toBe('replacement bytes')
    expect(persistence.getState()).toMatchObject({ currentProjectId: 'B', saveStatus: 'saved' })
  })

  it('retains edits and frees the prepared destination when the final outgoing flush fails', async () => {
    await openA()
    storedProject('B')
    let pendingImage: TestImage | undefined
    imageControls.set('blob:B.png', (image) => {
      pendingImage = image
    })
    const loading = persistence.getState().loadProject('B')
    await vi.waitFor(() => expect(pendingImage).toBeDefined())
    editA()
    db.save.mockRejectedValueOnce(new Error('quota exceeded'))
    pendingImage!.onload?.()
    expect(await loading).toBe(false)
    expect(persistence.getState()).toMatchObject({
      currentProjectId: 'A',
      saveStatus: 'error',
      isLoading: false,
    })
    expect(clips()[0].endTime).toBe(8)
    expect(media.getState().files[0].id).toBe('A-media-0')
    expect(history.getState().canUndo()).toBe(true)
    expect(revoked).toHaveBeenCalledWith('blob:B.png')
    expect(revoked).not.toHaveBeenCalledWith('blob:A.png')
  })

  it('flushes again when an outgoing edit arrives during an in-flight save', async () => {
    await openA()
    storedProject('B')
    const writing = deferred<void>()
    db.save.mockImplementationOnce(async (record, blobs) => {
      await writing.promise
      db.records.set(record.id, structuredClone(record))
      db.blobs.set(record.id, new Map(blobs))
    })
    const loading = persistence.getState().loadProject('B')
    await vi.waitFor(() => expect(db.save).toHaveBeenCalledTimes(1))
    editA()
    writing.resolve()
    expect(await loading).toBe(true)
    expect(db.records.get('A')!.name).toBe('Edited A')
    expect(JSON.parse(db.records.get('A')!.timelineState).tracks[0].clips[0].endTime).toBe(8)
  })

  it('re-prepares a same-project reload when edits arrive during decoding', async () => {
    await openA()
    let pendingImage: TestImage | undefined
    imageControls.set('blob:A.png', (image) => {
      pendingImage = image
      imageControls.delete('blob:A.png')
    })
    const loading = persistence.getState().loadProject('A')
    await vi.waitFor(() => expect(pendingImage).toBeDefined())
    editA()
    pendingImage!.onload?.()
    expect(await loading).toBe(true)
    expect(persistence.getState().projectMetadata!.name).toBe('Edited A')
    expect(clips()[0].endTime).toBe(8)
    expect(history.getState().canUndo()).toBe(false)
  })

  it('does not let delayed older thumbnail capture overwrite the switch flush', async () => {
    await openA()
    storedProject('B')
    const thumbnail = deferred<string | null>()
    persistence.setState({
      _captureProjectThumbnail: vi
        .fn<() => Promise<string | null>>()
        .mockImplementationOnce(() => thumbnail.promise)
        .mockResolvedValue(null),
    })
    const oldSave = persistence.getState().saveCurrentProject()
    editA()
    expect(await persistence.getState().loadProject('B')).toBe(true)
    thumbnail.resolve(null)
    await oldSave
    expect(db.records.get('A')!.name).toBe('Edited A')
    expect(JSON.parse(db.records.get('A')!.timelineState).tracks[0].clips[0].endTime).toBe(8)
    expect(persistence.getState()).toMatchObject({ currentProjectId: 'B', saveStatus: 'saved' })
  })

  it('別の項目を削除しても編集中の素材と履歴を維持する', async () => {
    await openA()
    editA()
    storedProject('B')
    const files = media.getState().files
    await persistence.getState().deleteProject('B')
    expect(persistence.getState()).toMatchObject({
      currentProjectId: 'A',
      needsProjectSelection: false,
    })
    expect(media.getState().files).toBe(files)
    history.getState().undo()
    expect(clips()[0].endTime).toBe(10)
  })

  it('keeps same-session Undo and Redo working, then clears them on active deletion', async () => {
    await openA()
    editA()
    history.getState().undo()
    expect(clips()[0].endTime).toBe(10)
    history.getState().redo()
    expect(clips()[0].endTime).toBe(8)
    playback.getState().play()
    await persistence.getState().deleteProject('A')
    expect(persistence.getState().needsProjectSelection).toBe(true)
    history.getState().undo()
    history.getState().redo()
    expect(clips()).toEqual([])
    expect(history.getState().canUndo()).toBe(false)
    expect(history.getState().canRedo()).toBe(false)
    expect(timeline.getState()).toMatchObject({
      selectedClipId: null,
      selectedClipIds: [],
      clipboardClipId: null,
    })
    expect(keyframes.getState().clipKeyframes.size).toBe(0)
    expect(keyframes.getState()).toMatchObject({
      selectedKeyframeId: null,
      clipboardKeyframes: null,
    })
    expect(playback.getState()).toMatchObject({
      currentTime: 0,
      isPlaying: false,
      playbackSpeed: 1,
    })
    expect(media.getState().files).toEqual([])
  })

  it.each(['A', 'B'])('invalidates pending adoption when %s is deleted', async (deletedId) => {
    await openA()
    storedProject('B')
    let pendingImage: TestImage | undefined
    imageControls.set('blob:B.png', (image) => {
      pendingImage = image
    })
    const loading = persistence.getState().loadProject('B')
    await vi.waitFor(() => expect(pendingImage).toBeDefined())
    await persistence.getState().deleteProject(deletedId)
    pendingImage!.onload?.()
    expect(await loading).toBe(false)
    expect(persistence.getState().currentProjectId).toBe(deletedId === 'A' ? null : 'A')
    expect(revoked).toHaveBeenCalledWith('blob:B.png')
    expect(db.records.has(deletedId)).toBe(false)
  })

  it('retains the session and Undo when active deletion fails', async () => {
    await openA()
    editA()
    db.remove.mockRejectedValueOnce(new Error('delete failed'))
    await persistence.getState().deleteProject('A')
    expect(persistence.getState().currentProjectId).toBe('A')
    expect(media.getState().files[0].id).toBe('A-media-0')
    expect(revoked).not.toHaveBeenCalled()
    history.getState().undo()
    expect(clips()[0].endTime).toBe(10)
  })
})
