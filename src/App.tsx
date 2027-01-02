import { Suspense, lazy, useEffect, useRef, useState } from 'react'

import { countPlaybackRender } from '@/lib/playbackRenderDiagnostic'

import { Header } from './components/layout/Header'
import { Sidebar, type SidebarTab } from './components/layout/Sidebar'
import { ImportActivity } from './components/media/ImportActivity'
import { PreviewCanvas, type PreviewCanvasHandle } from './components/preview/PreviewCanvas'
import { ProjectSelector } from './components/project'
import { ScopesPanel } from './components/scopes'
import { Timeline } from './components/timeline/Timeline'
import { Button, SurfaceProvider } from './components/ui'
import { KeyboardShortcutsHelp } from './components/ui/KeyboardShortcutsHelp'
import { getComparisonModeByKeyboardCode } from './config/comparisonModes'
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts'
import { useKeyboardShortcutsHelp } from './hooks/useKeyboardShortcutsHelp'
import { useTimelineDiffLifecycle } from './hooks/useTimelineDiff'
import { importLocalFiles } from './lib/media/importLocalFiles'
import { captureDroppedHandles } from './lib/media/localReference'
import { handleTimelineDiffShortcut } from './lib/media/timelineDiffNavigation'
import { captureCanvasScreenshot, downloadBlob } from './lib/screenshotExport'
import { useHistoryStore } from './stores/historyStore'
import { usePersistenceStore } from './stores/persistenceStore'
import { usePlaybackStore } from './stores/playbackStore'
import { useProjectStore } from './stores/projectStore'
import { useTimelineStore } from './stores/timelineStore'

const ExportDialog = lazy(() =>
  import('./components/layout/ExportDialog').then((module) => ({ default: module.ExportDialog })),
)

export default function App() {
  if (import.meta.env.VITE_PLAYBACK_RENDER_DIAGNOSTIC === '1') countPlaybackRender('App')
  useTimelineDiffLifecycle()
  useEffect(() => {
    window.addEventListener('drop', captureDroppedHandles, true)
    return () => window.removeEventListener('drop', captureDroppedHandles, true)
  }, [])

  const [isExportOpen, setIsExportOpen] = useState(false)
  const [isTimelineVisible, setIsTimelineVisible] = useState(true)
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('media')
  const [isSidebarVisible, setIsSidebarVisible] = useState(true)
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false)
  const [isProjectSelectorOpen, setIsProjectSelectorOpen] = useState(false)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const previewRef = useRef<PreviewCanvasHandle>(null)

  // Keyboard shortcuts help modal
  const shortcutsHelp = useKeyboardShortcutsHelp()

  // PERSIST-001: Initialize persistence store
  const {
    init: initPersistence,
    createNewProject,
    saveCurrentProject,
    needsProjectSelection,
  } = usePersistenceStore()

  // Initialize persistence and create a project if none exists
  useEffect(() => {
    let mounted = true
    const initialize = async () => {
      await initPersistence()
      // StrictModeの解除済み処理から、後で開いたプロジェクトを置き換えない。
      if (mounted && !usePersistenceStore.getState().currentProjectId) {
        await createNewProject()
      }
    }
    initialize()
    return () => {
      mounted = false
    }
  }, [initPersistence, createNewProject])

  const {
    setLoopIn,
    setLoopOut,
    clearLoop,
    addMarker,
    shuttleForward,
    shuttleBackward,
    shuttleStop,
    duration,
  } = useTimelineStore()
  const { togglePlay, seek, currentTime, isPlaying, stepFrame } = usePlaybackStore()
  const {
    toggleMetrics,
    setComparisonMode,
    toggleWebGLFlipAB,
    comparisonMode,
    setWebGLComparisonMode,
    webglComparisonSettings,
    toggleScopes,
  } = useProjectStore()
  const { undo, redo, runWithHistory } = useHistoryStore()

  useKeyboardShortcuts('app', (e) => {
    if (needsProjectSelection) return
    if (handleTimelineDiffShortcut(e)) return
    if (e.altKey) return

    // PERSIST-002: Save project (Ctrl+S)
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyS') {
      e.preventDefault()
      saveCurrentProject()
      return
    }

    // Undo/Redo (FIX-001)
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') {
      e.preventDefault()
      if (e.shiftKey) {
        redo()
      } else {
        undo()
      }
      return
    }

    if (e.ctrlKey || e.metaKey) {
      return
    }
    if (e.shiftKey && !['KeyM', 'KeyS', 'ArrowLeft', 'ArrowRight'].includes(e.code)) return

    const shortcutMode = getComparisonModeByKeyboardCode(e.code)
    if (shortcutMode) {
      e.preventDefault()
      setComparisonMode(shortcutMode)
      return
    }

    switch (e.code) {
      case 'Space':
        e.preventDefault()
        togglePlay()
        break
      case 'ArrowLeft':
        e.preventDefault()
        if (!isPlaying && !e.shiftKey) {
          // Frame step when paused (VID-001)
          stepFrame(-1)
        } else {
          seek(Math.max(0, currentTime - (e.shiftKey ? 5 : 1)))
        }
        break
      case 'ArrowRight':
        e.preventDefault()
        if (!isPlaying && !e.shiftKey) {
          // Frame step when paused (VID-001)
          stepFrame(1)
        } else {
          seek(Math.min(duration, currentTime + (e.shiftKey ? 5 : 1)))
        }
        break
      case 'KeyI':
        // Set loop in point (VID-003)
        e.preventDefault()
        runWithHistory(setLoopIn)
        break
      case 'KeyO':
        // Set loop out point (VID-003)
        e.preventDefault()
        runWithHistory(setLoopOut)
        break
      case 'Escape':
        if (usePlaybackStore.getState().reviewLoop) {
          e.preventDefault()
          usePlaybackStore.getState().pause()
          break
        }
        // Clear loop region (VID-003)
        e.preventDefault()
        runWithHistory(clearLoop)
        break
      case 'Home':
        e.preventDefault()
        seek(0)
        break
      case 'End':
        e.preventDefault()
        seek(duration)
        break
      case 'KeyE':
        e.preventDefault()
        setIsExportOpen(true)
        break
      case 'KeyT':
        e.preventDefault()
        setIsTimelineVisible((v) => !v)
        break
      case 'KeyB':
        e.preventDefault()
        setIsSidebarVisible((v) => !v)
        break
      case 'KeyM':
        // Toggle quality metrics (VID-004) with Shift, add marker without
        e.preventDefault()
        if (e.shiftKey) {
          toggleMetrics()
        } else {
          addMarker()
        }
        break
      case 'KeyS':
        // Quick screenshot (Shift+S)
        if (e.shiftKey) {
          e.preventDefault()
          const frame = previewRef.current?.captureFrame() ?? null
          if (!frame) {
            console.warn(
              'Quick screenshot skipped because the current comparison frame is not ready',
            )
            break
          }
          captureCanvasScreenshot(frame, 'png').then((blob) => {
            if (blob) {
              downloadBlob(blob, `dualview-screenshot-${Date.now()}.png`)
            }
          })
        }
        break
      // J/K/L Shuttle controls (TL-005)
      case 'KeyJ':
        e.preventDefault()
        shuttleBackward()
        break
      case 'KeyK':
        e.preventDefault()
        shuttleStop()
        break
      case 'KeyL':
        e.preventDefault()
        shuttleForward()
        break
      // WEBGL-008: Flip A/B in WebGL comparison mode
      case 'KeyF':
        if (comparisonMode === 'webgl-compare') {
          e.preventDefault()
          toggleWebGLFlipAB()
        }
        break
      // SCOPE-005: Focus Peaking toggle (P key)
      case 'KeyP':
        e.preventDefault()
        // If already in focus-peak mode, switch back to perceptual diff
        if (
          comparisonMode === 'webgl-compare' &&
          webglComparisonSettings.mode === 'exposure-focus-peak'
        ) {
          setWebGLComparisonMode('diff-perceptual')
        } else {
          // Switch to webgl-compare mode with focus-peak
          setComparisonMode('webgl-compare')
          setWebGLComparisonMode('exposure-focus-peak')
        }
        break
      // SCOPE-006: Zebra Stripes toggle (Z key)
      case 'KeyZ':
        e.preventDefault()
        // If already in zebra mode, switch back to perceptual diff
        if (
          comparisonMode === 'webgl-compare' &&
          webglComparisonSettings.mode === 'exposure-zebra'
        ) {
          setWebGLComparisonMode('diff-perceptual')
        } else {
          // Switch to webgl-compare mode with zebra
          setComparisonMode('webgl-compare')
          setWebGLComparisonMode('exposure-zebra')
        }
        break
      // SCOPE-001/002/003: Toggle video scopes panel (G key)
      case 'KeyG':
        e.preventDefault()
        toggleScopes()
        break
    }
  })

  // Global drag and drop
  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault()
    await importLocalFiles(e.dataTransfer.files, (media, index) => {
      if (index > 1) return
      const { tracks, addClip } = useTimelineStore.getState()
      const track = tracks.find((item) => item.type === (index === 0 ? 'a' : 'b'))
      if (track && track.clips.length === 0 && track.acceptedTypes.includes(media.type)) {
        addClip(track.id, media.id, 0, media.duration || 10)
      }
    })
  }

  const preventFileDrop = (e: React.DragEvent) => {
    e.preventDefault()
  }

  const dialogs = (
    <>
      <KeyboardShortcutsHelp isOpen={shortcutsHelp.isOpen} onClose={shortcutsHelp.close} />
      <ProjectSelector
        isOpen={isProjectSelectorOpen}
        onClose={() => setIsProjectSelectorOpen(false)}
      />
    </>
  )

  if (needsProjectSelection) {
    return (
      <SurfaceProvider value={1}>
        <main
          className="surface-wash flex h-screen flex-col items-center justify-center gap-4"
          onDrop={preventFileDrop}
          onDragOver={preventFileDrop}
        >
          <h1 className="text-lg font-semibold">No project selected</h1>
          <p className="text-sm text-text-muted">Open or create a project to continue editing.</p>
          <Button title="Open Projects" onClick={() => setIsProjectSelectorOpen(true)}>
            Open Projects
          </Button>
          {dialogs}
        </main>
      </SurfaceProvider>
    )
  }

  return (
    <SurfaceProvider value={1}>
      <div
        className="surface-wash h-screen flex flex-col overflow-hidden"
        onDrop={handleDrop}
        onDragOver={preventFileDrop}
      >
        <ImportActivity />
        <Header
          onExport={() => setIsExportOpen(true)}
          onShowShortcuts={shortcutsHelp.open}
          onToggleSidebar={() => setIsMobileSidebarOpen(true)}
          onOpenProjects={() => setIsProjectSelectorOpen(true)}
        />

        <div className="flex-1 flex overflow-hidden">
          {/* Mobile sidebar drawer (only renders when open) */}
          {isMobileSidebarOpen && (
            <Sidebar
              activeTab={sidebarTab}
              setActiveTab={setSidebarTab}
              isMobileOpen={true}
              onMobileClose={() => setIsMobileSidebarOpen(false)}
              onOpenProjects={() => setIsProjectSelectorOpen(true)}
            />
          )}

          {/* Desktop sidebar */}
          {!isMobileSidebarOpen &&
            (isSidebarVisible ? (
              <Sidebar
                activeTab={sidebarTab}
                setActiveTab={setSidebarTab}
                onCollapse={() => setIsSidebarVisible(false)}
                onOpenProjects={() => setIsProjectSelectorOpen(true)}
              />
            ) : (
              /* Collapsed sidebar - click to expand (desktop only) */
              <div
                onClick={() => setIsSidebarVisible(true)}
                className="surface-control w-8 border-r border-border cursor-pointer flex items-center justify-center group transition-colors hide-mobile"
                title={comparisonMode === 'audio' ? 'Open Sidebar' : 'Open Sidebar (B)'}
              >
                <span className="text-text-muted group-hover:text-text-primary text-lg">→</span>
              </div>
            ))}

          <main className="flex-1 flex flex-col overflow-hidden relative">
            <PreviewCanvas
              ref={previewRef}
              canvasRef={canvasRef}
              isTimelineVisible={isTimelineVisible}
            />
            {isTimelineVisible && (
              <Timeline
                onOpenReview={() => {
                  setSidebarTab('review')
                  if (window.matchMedia('(max-width: 768px)').matches) setIsMobileSidebarOpen(true)
                  else setIsSidebarVisible(true)
                }}
              />
            )}

            {/* Timeline toggle button */}
            <button
              onClick={() => setIsTimelineVisible((v) => !v)}
              className="surface-control ui-radius-md absolute bottom-2 right-2 z-50 border px-2 py-1 text-xs text-text-secondary hide-mobile"
              title="Toggle Timeline (T)"
            >
              {isTimelineVisible ? 'Hide Timeline' : 'Show Timeline'}
            </button>
          </main>
        </div>

        {/* SCOPE-001, SCOPE-002, SCOPE-003: Video Scopes Panel */}
        <ScopesPanel />

        {isExportOpen && (
          <Suspense fallback={null}>
            <ExportDialog
              isOpen
              onClose={() => setIsExportOpen(false)}
              canvasRef={canvasRef}
              captureFrame={(options) => previewRef.current?.captureFrame(options) ?? null}
            />
          </Suspense>
        )}
        {dialogs}
      </div>
    </SurfaceProvider>
  )
}
