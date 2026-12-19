import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  ZoomIn,
  ZoomOut,
  Volume2,
  VolumeX,
  Lock,
  Unlock,
  Settings,
  Video,
  Image,
  Music,
  ChevronLeft,
  ChevronRight,
  Repeat,
  Flag,
  X,
  Scissors,
  Copy,
  Magnet,
  ArrowRightLeft,
  Plus,
  Type,
  Trash2,
} from 'lucide-react'
import { useRef, useEffect, useCallback, useState, useMemo } from 'react'
import type { DragEvent } from 'react'
import { createPortal } from 'react-dom'

import { useEdgeAutoScroll } from '../../hooks/useEdgeAutoScroll'
import { useKeyboardShortcuts } from '../../hooks/useKeyboardShortcuts'
import { useMarqueeSelect } from '../../hooks/useMarqueeSelect'
import { useTimelineDrag, useTimelineTrim } from '../../hooks/useTimelineDrag'
import { useTimelineKeys } from '../../hooks/useTimelineKeys'
import { useTimelineViewport } from '../../hooks/useTimelineViewport'
import { MEDIA_DRAG_TYPE, type MediaDragData } from '../../lib/media/dragData'
import { countPlaybackRender } from '../../lib/playbackRenderDiagnostic'
import { formatTime, cn } from '../../lib/utils'
import { useHistoryStore } from '../../stores/historyStore'
import { useMediaStore } from '../../stores/mediaStore'
import { usePlaybackStore } from '../../stores/playbackStore'
import { useTimelineStore } from '../../stores/timelineStore'
import type { MediaType } from '../../types'
import { Button, ElevatedSurface, IconButton } from '../ui'
import { ClipContextMenu } from './ClipContextMenu'
import { TimelineClip } from './TimelineClip'
import { TimelineDiffControls } from './TimelineDiffControls'
import { TimelineDiffLane } from './TimelineDiffLane'

export function Timeline() {
  if (import.meta.env.VITE_PLAYBACK_RENDER_DIAGNOSTIC === '1') countPlaybackRender('Timeline')
  const containerRef = useRef<HTMLDivElement>(null)
  const playheadRef = useRef<HTMLDivElement>(null)
  const viewport = useTimelineViewport(containerRef)
  useTimelineKeys()
  const [openTrackSettings, setOpenTrackSettings] = useState<string | null>(null)
  // Simplified timeline - hide advanced tools by default (Cognitive Load reduction)
  const [showAdvancedTools, setShowAdvancedTools] = useState(false)
  // TL-013: Context menu state
  const [contextMenu, setContextMenu] = useState<{
    x: number
    y: number
    clipId: string
    trackId: string
  } | null>(null)

  // Add track menu state
  const [showAddTrackMenu, setShowAddTrackMenu] = useState(false)
  const [menuPosition, setMenuPosition] = useState({ left: 0, top: 0 })
  const positionMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    setMenuPosition({
      left: rect.right + 4,
      top: Math.max(8, Math.min(rect.top, window.innerHeight - 220)),
    })
  }

  // Drag-and-drop state for media from library
  const [dragOverTrackId, setDragOverTrackId] = useState<string | null>(null)
  const [dropIndicatorX, setDropIndicatorX] = useState<number | null>(null)

  // FILMSTRIP-001, FILMSTRIP-002: Filmstrip state
  const [showFilmstrip, setShowFilmstrip] = useState(true)

  // Playback store for play/pause/seek
  const {
    currentTime,
    isPlaying,
    playbackSpeed,
    togglePlay,
    seek,
    stepFrame,
    getCurrentFrame,
    setSpeed: setPlaybackSpeed,
  } = usePlaybackStore()

  // Timeline store for tracks, clips, and timeline-specific state
  const {
    tracks,
    duration,
    zoom,
    selectedClipId,
    toggleTrackMute,
    toggleTrackLock,
    selectClip,
    setTrackAcceptedTypes,
    removeClip,
    addClip,
    splitClip,
    editError,
    clearEditError,
    splitAndKeepLeft,
    splitAndKeepRight,
    duplicateClip,
    frameRate,
    // VID-003: Loop region
    loopRegion,
    setLoopIn,
    clearLoop,
    // VID-006: Markers
    markers,
    addMarker,
    removeMarker,
    jumpToMarker,
    // TL-005: Shuttle controls
    shuttleSpeed,
    // TL-003: Snap
    snapEnabled,
    toggleSnap,
    // TL-004: Multi-clip selection
    selectedClipIds,
    toggleSelection,
    selectAllClips,
    clearSelection,
    // TL-002: Copy/paste
    copyClip,
    pasteClip,
    // TL-007: Ripple
    rippleEnabled,
    toggleRipple,
    // Track management
    addTrack,
    removeTrack,
    // Overlap detection
    getOverlappingClips,
  } = useTimelineStore()

  const { getFile } = useMediaStore()
  const { pushState, runWithHistory } = useHistoryStore()

  const pixelsPerSecond = 50 * zoom
  const timelineWidth = duration * pixelsPerSecond

  // TL-003: Enhanced drag state management (OpenCut pattern)
  const {
    handleMouseDown: handleDragMouseDown,
    getClipPosition,
    consumeClick,
    isClipDragging,
    isClipSnapped,
    getSnapIndicator,
    isDragging,
  } = useTimelineDrag({
    pixelsPerSecond,
  })

  // TL-006: Enhanced trim state management
  const {
    trimState,
    preview: trimPreview,
    handleTrimStart,
    isTrimming,
    getTrimSnapIndicator,
  } = useTimelineTrim({
    pixelsPerSecond,
  })

  // TL-005: Edge auto-scroll during drag/trim
  useEdgeAutoScroll(containerRef, {
    contentWidth: timelineWidth,
    isActive: isDragging || isTrimming || viewport.scrubbing,
    edgeThreshold: 80,
    maxScrollSpeed: 12,
  })

  // TL-004: Marquee selection
  const {
    isSelecting,
    handleMouseDown: handleMarqueeMouseDown,
    getSelectionBoxStyle,
  } = useMarqueeSelect({
    containerRef,
  })

  // Close track settings and add track menu when clicking outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (openTrackSettings && !(e.target as Element).closest('[data-track-settings]')) {
        setOpenTrackSettings(null)
      }
      if (showAddTrackMenu && !(e.target as Element).closest('[data-add-track-menu]')) {
        setShowAddTrackMenu(false)
      }
    }
    document.addEventListener('click', handleClickOutside)
    return () => document.removeEventListener('click', handleClickOutside)
  }, [openTrackSettings, showAddTrackMenu])

  // Handle clip mouse down - delegates to drag hook with track lock check
  const handleClipMouseDown = useCallback(
    (e: React.PointerEvent, clipId: string, trackId: string, startTime: number) => {
      const track = tracks.find((t) => t.id === trackId)
      if (track?.locked) return
      handleDragMouseDown(e, clipId, trackId, startTime)
    },
    [tracks, handleDragMouseDown],
  )

  // Handle drag over for media drop from library
  const handleTrackDragOver = useCallback(
    (e: DragEvent<HTMLDivElement>, trackId: string) => {
      // Check if this is a media drag from the library
      if (!e.dataTransfer.types.includes(MEDIA_DRAG_TYPE)) return

      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'

      // Check if track accepts the drag
      const track = tracks.find((t) => t.id === trackId)
      if (track?.locked) {
        e.dataTransfer.dropEffect = 'none'
        return
      }

      setDragOverTrackId(trackId)

      // Calculate drop position in timeline
      if (containerRef.current) {
        const rect = containerRef.current.getBoundingClientRect()
        const x = e.clientX - rect.left + containerRef.current.scrollLeft
        setDropIndicatorX(x)
      }
    },
    [tracks],
  )

  const handleTrackDragLeave = useCallback((e: DragEvent<HTMLDivElement>) => {
    // Only clear if we're leaving the track entirely
    const relatedTarget = e.relatedTarget as HTMLElement
    if (!relatedTarget?.closest('[data-track-drop-zone]')) {
      setDragOverTrackId(null)
      setDropIndicatorX(null)
    }
  }, [])

  const handleTrackDrop = useCallback(
    (e: DragEvent<HTMLDivElement>, trackId: string) => {
      e.preventDefault()

      // Get the drag data
      const dragDataStr = e.dataTransfer.getData(MEDIA_DRAG_TYPE)
      if (!dragDataStr) return

      try {
        const dragData: MediaDragData = JSON.parse(dragDataStr)
        const track = tracks.find((t) => t.id === trackId)

        if (!track || track.locked) return

        // Check if track accepts this media type
        if (!track.acceptedTypes.includes(dragData.mediaType)) {
          console.warn(`Track ${track.name} does not accept ${dragData.mediaType}`)
          return
        }

        // Calculate drop time from position
        let dropTime = 0
        if (containerRef.current) {
          const rect = containerRef.current.getBoundingClientRect()
          const x = e.clientX - rect.left + containerRef.current.scrollLeft
          dropTime = Math.max(0, x / pixelsPerSecond)
        }

        // Push history for undo
        pushState()

        // Add clip at drop position
        addClip(trackId, dragData.mediaId, dropTime, dragData.duration)
      } catch (err) {
        console.error('Failed to parse drag data:', err)
      } finally {
        setDragOverTrackId(null)
        setDropIndicatorX(null)
      }
    },
    [tracks, pixelsPerSecond, addClip, pushState],
  )

  // Handle trim mouse down - delegates to trim hook with track lock check
  const handleTrimMouseDown = useCallback(
    (
      e: React.PointerEvent,
      clipId: string,
      side: 'start' | 'end',
      clipTime: number,
      trackId: string,
    ) => {
      const track = tracks.find((t) => t.id === trackId)
      if (track?.locked) return
      handleTrimStart(e, clipId, side, clipTime)
    },
    [tracks, handleTrimStart],
  )

  useKeyboardShortcuts('timeline', (e) => {
    if (e.altKey || e.shiftKey) return

    // Delete selected clip(s)
    if (
      (e.key === 'Delete' || e.key === 'Backspace') &&
      !e.ctrlKey &&
      !e.metaKey &&
      (selectedClipId || selectedClipIds.length > 0)
    ) {
      e.preventDefault()
      const clipsToDelete =
        selectedClipIds.length > 0 ? selectedClipIds : selectedClipId ? [selectedClipId] : []
      if (clipsToDelete.length > 0) {
        pushState()
        clipsToDelete.forEach((clipId) => {
          const track = tracks.find((t) => t.clips.some((c) => c.id === clipId))
          if (track && !track.locked) {
            removeClip(clipId)
          }
        })
        clearSelection()
      }
    }

    // Split clip at playhead (TL-001)
    if (e.key === 's' && !e.ctrlKey && !e.metaKey && !e.shiftKey && selectedClipId) {
      e.preventDefault()
      const track = tracks.find((t) => t.clips.some((c) => c.id === selectedClipId))
      if (track && !track.locked) {
        runWithHistory(() => splitClip(selectedClipId, currentTime))
      }
    }

    // Keep left of playhead (Q)
    if (e.key === 'q' && !e.ctrlKey && !e.metaKey && !e.shiftKey && selectedClipId) {
      e.preventDefault()
      const track = tracks.find((t) => t.clips.some((c) => c.id === selectedClipId))
      if (track && !track.locked) {
        runWithHistory(() => splitAndKeepLeft(selectedClipId, currentTime))
      }
    }

    // Keep right of playhead (W)
    if (e.key === 'w' && !e.ctrlKey && !e.metaKey && !e.shiftKey && selectedClipId) {
      e.preventDefault()
      const track = tracks.find((t) => t.clips.some((c) => c.id === selectedClipId))
      if (track && !track.locked) {
        runWithHistory(() => splitAndKeepRight(selectedClipId, currentTime))
      }
    }

    // Duplicate clip (TL-002)
    if (e.key === 'd' && (e.ctrlKey || e.metaKey) && selectedClipId) {
      e.preventDefault()
      const track = tracks.find((t) => t.clips.some((c) => c.id === selectedClipId))
      if (track && !track.locked) {
        pushState()
        duplicateClip(selectedClipId)
      }
    }

    // Copy clip (TL-002)
    if (e.key === 'c' && (e.ctrlKey || e.metaKey) && selectedClipId) {
      e.preventDefault()
      copyClip(selectedClipId)
    }

    // Paste clip (TL-002)
    if (e.key === 'v' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      // Paste to the first available track at playhead
      const track = tracks.find((t) => !t.locked)
      if (track) {
        pushState()
        pasteClip(track.id, currentTime)
      }
    }

    // Select all clips (TL-004)
    if (e.key === 'a' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      selectAllClips()
    }

    // Toggle snap (TL-003)
    if (e.key === 'n' && !e.ctrlKey && !e.metaKey) {
      e.preventDefault()
      toggleSnap()
    }

    // Toggle ripple (TL-007)
    if (e.key === 'r' && !e.ctrlKey && !e.metaKey) {
      e.preventDefault()
      toggleRipple()
    }
  })

  // TL-015: Generate adaptive time markers based on zoom level
  const timeMarkers = useMemo(() => {
    const markers: { time: number; major: boolean }[] = []

    // Calculate optimal interval based on pixels per second
    // Aim for major markers every ~100px, minor markers every ~25px
    const targetMajorSpacing = 100 // pixels
    const targetMinorSpacing = 25 // pixels

    // Calculate time intervals
    const majorIntervalSec = targetMajorSpacing / pixelsPerSecond
    const minorIntervalSec = targetMinorSpacing / pixelsPerSecond

    // Snap to nice values (1, 2, 5, 10, 15, 30, 60, etc.)
    const niceIntervals = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]
    const majorInterval = niceIntervals.find((i) => i >= majorIntervalSec) || 600
    const proposedMinorInterval =
      niceIntervals.find((i) => i >= minorIntervalSec && i < majorInterval) || majorInterval / 4

    const minorInterval =
      pixelsPerSecond / frameRate >= 8
        ? 1 / frameRate
        : Math.max(1 / frameRate, Math.ceil(proposedMinorInterval * frameRate) / frameRate)
    // Generate markers
    for (
      let t = Math.max(
        0,
        Math.floor(viewport.view.left / pixelsPerSecond / minorInterval) * minorInterval,
      );
      t <=
      Math.min(
        duration,
        (viewport.view.left + viewport.view.width) / pixelsPerSecond + majorInterval,
      );
      t += minorInterval
    ) {
      const isMajor =
        Math.abs(t % majorInterval) < 0.001 || Math.abs((t % majorInterval) - majorInterval) < 0.001
      markers.push({ time: t, major: isMajor })
    }

    return markers
  }, [duration, pixelsPerSecond, viewport.view.left, viewport.view.width, frameRate])

  // Format time based on zoom level (show frames at high zoom)
  const formatMarkerTime = useCallback(
    (seconds: number) => {
      if (pixelsPerSecond > 200) {
        // High zoom - show frames
        const totalFrames = Math.floor(seconds * frameRate)
        const frames = totalFrames % frameRate
        const secs = Math.floor(totalFrames / frameRate)
        return `${secs}:${frames.toString().padStart(2, '0')}`
      } else if (pixelsPerSecond > 50) {
        // Medium zoom - show seconds.ms
        return seconds.toFixed(1)
      } else {
        // Low zoom - show MM:SS
        return formatTime(seconds)
      }
    },
    [pixelsPerSecond, frameRate],
  )

  return (
    <div
      data-timeline-panel
      tabIndex={0}
      aria-label="タイムライン"
      onScrollCapture={() => {
        setOpenTrackSettings(null)
        setShowAddTrackMenu(false)
      }}
      onClickCapture={viewport.clickCapture}
      onPointerDownCapture={viewport.pointerDown}
      onPointerMove={viewport.pointerMove}
      onPointerUp={(e) => {
        viewport.pointerMove(e)
        viewport.stop()
      }}
      onPointerCancel={viewport.stop}
      onLostPointerCapture={viewport.stop}
      className={cn(
        'h-64 md:h-80 bg-surface border-t border-border flex flex-col select-none outline-none focus-visible:ring-2 focus-visible:ring-primary',
        viewport.panning
          ? 'cursor-grabbing [&_*]:cursor-grabbing'
          : viewport.hand && 'cursor-grab [&_*]:cursor-grab',
      )}
    >
      {editError && (
        <div
          role="alert"
          className="flex items-center gap-2 border-b border-border px-4 py-2 text-sm text-warning"
        >
          <span className="flex-1">{editError}</span>
          <button type="button" onClick={clearEditError} aria-label="編集メッセージを閉じる">
            ×
          </button>
        </div>
      )}
      {/* Transport controls - Miller's Law: Grouped into logical chunks */}
      <ElevatedSurface asChild offset={1}>
        <div className="h-10 px-2 md:px-4 flex items-center justify-between border-b border-border">
          {/* Left: Playback controls - Law of Proximity */}
          <div className="flex items-center gap-1">
            {/* Core transport - most used actions grouped together */}
            <div className="flex items-center ui-radius-md bg-surface p-0.5 gap-0.5">
              <IconButton
                variant="secondary"
                onClick={() => seek(0)}
                title="Go to start (Home)"
                className="h-7 w-7"
              >
                <SkipBack className="w-3.5 h-3.5" />
              </IconButton>
              <IconButton
                variant="secondary"
                onClick={() => stepFrame(-1)}
                disabled={isPlaying}
                title="Previous frame (←)"
                className="h-7 w-7"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </IconButton>
              {/* Primary action - Von Restorff Effect */}
              <IconButton
                variant="secondary"
                onClick={togglePlay}
                title="Play/Pause (Space)"
                className={`h-8 w-8 ${isPlaying ? 'bg-primary/20 text-primary' : ''}`}
              >
                {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
              </IconButton>
              <IconButton
                variant="secondary"
                onClick={() => stepFrame(1)}
                disabled={isPlaying}
                title="Next frame (→)"
                className="h-7 w-7"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </IconButton>
              <IconButton
                variant="secondary"
                onClick={() => seek(duration)}
                title="Go to end (End)"
                className="h-7 w-7"
              >
                <SkipForward className="w-3.5 h-3.5" />
              </IconButton>
            </div>

            {/* Time display - Goal-Gradient Effect: Show progress */}
            <div className="ml-2 md:ml-3 flex items-center gap-2">
              <div
                data-testid="timeline-current-time"
                className="text-xs md:text-sm font-mono text-foreground tabular-nums"
              >
                {formatTime(currentTime)}
              </div>
              {/* Visual progress indicator - hidden on small screens */}
              <div className="hidden sm:block w-16 h-1 ui-radius-sm bg-surface relative overflow-hidden">
                <div
                  className="absolute inset-y-0 left-0 bg-primary transition-all duration-75"
                  style={{ width: `${(currentTime / duration) * 100}%` }}
                />
              </div>
              <div className="hidden sm:block text-sm font-mono text-muted-foreground tabular-nums">
                {formatTime(duration)}
              </div>
              <span className="hidden md:inline ui-radius-sm text-[10px] text-muted-foreground px-1.5 py-0.5 bg-surface font-mono">
                F:{getCurrentFrame()}
              </span>
            </div>
          </div>

          {/* Center: Speed control - Hick's Law: Limited options (hidden on mobile) */}
          <div className="hidden md:flex items-center gap-3">
            {/* Speed selector with visual feedback */}
            <div className="flex items-center gap-0.5 ui-radius-md bg-surface p-0.5">
              {[0.5, 1, 2].map((speed) => (
                <button
                  key={speed}
                  onClick={() => setPlaybackSpeed(speed)}
                  className={cn(
                    'surface-control-elevation ui-radius-sm border px-2.5 py-1 text-xs font-medium transition-all duration-150',
                    playbackSpeed === speed && shuttleSpeed === 0
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'surface-control text-muted-foreground hover:text-foreground',
                  )}
                >
                  {speed === 1 ? '1×' : `${speed}×`}
                </button>
              ))}
            </div>
            {/* Shuttle speed indicator - clear visual feedback */}
            {shuttleSpeed !== 0 && (
              <div
                className={cn(
                  'px-2.5 py-1 text-xs font-mono font-medium animate-pulse-subtle',
                  shuttleSpeed > 0 ? 'bg-green-600/90 text-white' : 'bg-orange-600/90 text-white',
                )}
              >
                {shuttleSpeed > 0 ? '▶▶' : '◀◀'} {Math.abs(shuttleSpeed)}×
              </div>
            )}
            <div className="hidden lg:flex items-center gap-1">
              <kbd className="kbd">J</kbd>
              <kbd className="kbd">K</kbd>
              <kbd className="kbd">L</kbd>
            </div>
          </div>

          {/* Right: Tools and zoom - Simplified by default */}
          <div className="flex items-center gap-1">
            {/* FILMSTRIP-002: Toggle filmstrip view */}
            <IconButton
              variant="secondary"
              onClick={() => setShowFilmstrip(!showFilmstrip)}
              title={showFilmstrip ? 'Hide filmstrip' : 'Show filmstrip'}
              className={`hidden md:flex h-7 w-7 ${showFilmstrip ? 'bg-primary/10 text-primary' : ''}`}
            >
              <Video className="w-3.5 h-3.5" />
            </IconButton>

            {/* Advanced tools toggle - Cognitive Load reduction (hidden on mobile) */}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setShowAdvancedTools(!showAdvancedTools)}
              title="Toggle advanced tools"
              className={`hidden md:flex h-7 px-2 text-[10px] gap-1 ${showAdvancedTools ? 'bg-primary/10 text-primary' : ''}`}
            >
              <Settings className="w-3 h-3" />
              <span className="hidden sm:inline">{showAdvancedTools ? 'Less' : 'More'}</span>
            </Button>

            {/* Advanced tools - hidden by default for simplicity */}
            {showAdvancedTools && (
              <>
                {/* Loop controls */}
                <div className="flex items-center gap-0.5 ui-radius-md bg-surface p-0.5 ml-1">
                  <IconButton
                    variant="secondary"
                    onClick={() => runWithHistory(loopRegion ? clearLoop : setLoopIn)}
                    title={loopRegion ? 'ループ範囲を解除（Esc）' : 'ループ開始を設定'}
                    className={`h-7 w-7 ${loopRegion ? 'bg-primary/20 text-primary' : ''}`}
                  >
                    <Repeat className="w-3.5 h-3.5" />
                  </IconButton>
                  {loopRegion && (
                    <span className="text-[10px] text-primary font-mono px-1">
                      {formatTime(loopRegion.inPoint)}→{formatTime(loopRegion.outPoint)}
                    </span>
                  )}
                </div>

                {/* Clip editing tools */}
                <div
                  className={cn(
                    'flex items-center gap-0.5 ui-radius-md bg-surface p-0.5 transition-opacity',
                    !selectedClipId && 'opacity-40',
                  )}
                >
                  <IconButton
                    variant="secondary"
                    onClick={() => {
                      if (selectedClipId) {
                        const track = tracks.find((t) =>
                          t.clips.some((c) => c.id === selectedClipId),
                        )
                        if (track && !track.locked) {
                          runWithHistory(() => splitClip(selectedClipId, currentTime))
                        }
                      }
                    }}
                    disabled={!selectedClipId}
                    title={'Split at playhead (Ctrl+Shift+D)'}
                    className="h-7 w-7"
                  >
                    <Scissors className="w-3.5 h-3.5" />
                  </IconButton>
                  <IconButton
                    variant="secondary"
                    onClick={() => {
                      if (selectedClipId) {
                        const track = tracks.find((t) =>
                          t.clips.some((c) => c.id === selectedClipId),
                        )
                        if (track && !track.locked) {
                          pushState()
                          duplicateClip(selectedClipId)
                        }
                      }
                    }}
                    disabled={!selectedClipId}
                    title="Duplicate (⌘D)"
                    className="h-7 w-7"
                  >
                    <Copy className="w-3.5 h-3.5" />
                  </IconButton>
                </div>

                {/* Toggle tools */}
                <div className="flex items-center gap-0.5">
                  <Button
                    variant="secondary"
                    size="icon"
                    onClick={() => addMarker()}
                    title="Add marker (M)"
                    className="h-7 w-7 relative"
                  >
                    <Flag className="w-3.5 h-3.5" aria-hidden="true" />
                    {markers.length > 0 && (
                      <span className="absolute -top-0.5 -right-0.5 w-3 h-3 bg-warning text-[8px] text-warning-foreground font-bold flex items-center justify-center">
                        {markers.length}
                      </span>
                    )}
                  </Button>
                  <IconButton
                    variant="secondary"
                    onClick={toggleSnap}
                    title="スナップを許可（Shift＋ドラッグ）"
                    className={`h-7 w-7 ${snapEnabled ? 'bg-primary/20 text-primary' : ''}`}
                  >
                    <Magnet className="w-3.5 h-3.5" />
                  </IconButton>
                  <IconButton
                    variant="secondary"
                    onClick={toggleRipple}
                    title="リップル編集"
                    className={`h-7 w-7 ${rippleEnabled ? 'bg-primary/20 text-primary' : ''}`}
                  >
                    <ArrowRightLeft className="w-3.5 h-3.5" />
                  </IconButton>
                </div>
              </>
            )}

            {/* Zoom controls - always visible */}
            <div className="flex items-center gap-0.5 ui-radius-md bg-surface p-0.5 ml-1 md:ml-2">
              <IconButton
                variant="secondary"
                onClick={() => viewport.zoomTo(zoom / 1.2)}
                className="h-7 w-7"
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </IconButton>
              <span className="hidden sm:inline text-[10px] text-muted-foreground w-10 text-center font-mono">
                {Math.round(zoom * 100)}%
              </span>
              <IconButton
                variant="secondary"
                onClick={() => viewport.zoomTo(zoom * 1.2)}
                className="h-7 w-7"
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </IconButton>
            </div>
          </div>
        </div>
      </ElevatedSurface>

      <TimelineDiffControls />

      {/* Timeline area */}
      <div className="flex-1 flex overflow-hidden">
        {/* Track labels - hidden on mobile */}
        <div className="hidden md:block w-40 flex-shrink-0 border-r border-border overflow-hidden">
          <div style={{ transform: `translateY(-${viewport.view.top}px)` }}>
            <div className="h-6 border-b border-border" /> {/* Ruler spacer */}
            <div className="h-[34px] border-b border-border" aria-hidden="true" />
            {tracks.map((track) => (
              <div
                key={track.id}
                className="h-12 md:h-16 px-2 flex flex-col justify-center border-b border-border relative"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-muted-foreground truncate">
                    {track.name}
                  </span>
                  <div className="flex gap-1">
                    <button
                      data-track-settings
                      onClick={(e) => {
                        positionMenu(e)
                        setOpenTrackSettings(openTrackSettings === track.id ? null : track.id)
                      }}
                      className={cn(
                        'surface-control ui-radius-sm inline-flex h-7 w-7 items-center justify-center border p-0',
                        openTrackSettings === track.id && 'bg-surface',
                      )}
                      title="Track Settings"
                    >
                      <Settings className="w-3 h-3 text-muted-foreground" />
                    </button>
                    <button
                      onClick={() => toggleTrackMute(track.id)}
                      className="surface-control ui-radius-sm inline-flex h-7 w-7 items-center justify-center border p-0"
                      title={track.muted ? 'Unmute' : 'Mute'}
                    >
                      {track.muted ? (
                        <VolumeX className="w-3 h-3 text-destructive" />
                      ) : (
                        <Volume2 className="w-3 h-3 text-muted-foreground" />
                      )}
                    </button>
                    <button
                      onClick={() => toggleTrackLock(track.id)}
                      className="surface-control ui-radius-sm inline-flex h-7 w-7 items-center justify-center border p-0"
                      title={track.locked ? 'Unlock' : 'Lock'}
                    >
                      {track.locked ? (
                        <Lock className="w-3 h-3 text-warning" />
                      ) : (
                        <Unlock className="w-3 h-3 text-muted-foreground" />
                      )}
                    </button>
                  </div>
                </div>
                {/* Accepted types indicator */}
                <div className="flex gap-1 mt-1">
                  {track.acceptedTypes.includes('video') && (
                    <span title="Accepts video">
                      <Video className="w-3 h-3 text-green-400" />
                    </span>
                  )}
                  {track.acceptedTypes.includes('image') && (
                    <span title="Accepts images">
                      <Image className="w-3 h-3 text-blue-400" />
                    </span>
                  )}
                </div>

                {/* Track settings dropdown */}
                {openTrackSettings === track.id &&
                  createPortal(
                    <ElevatedSurface asChild offset={1}>
                      <div
                        data-track-settings
                        style={{
                          ...menuPosition,
                          maxHeight: `calc(100vh - ${menuPosition.top + 8}px)`,
                        }}
                        className="ui-radius-md fixed overflow-y-auto z-50 border border-transparent p-2 min-w-[140px]"
                      >
                        <div className="text-xs font-medium text-muted-foreground mb-2">
                          Accepted Media Types
                        </div>
                        {(['video', 'image'] as MediaType[]).map((type) => {
                          const isActive = track.acceptedTypes.includes(type)
                          const Icon = type === 'video' ? Video : Image
                          return (
                            <label
                              key={type}
                              className="flex items-center gap-2 ui-radius-sm py-1 cursor-pointer surface-menu-item px-1"
                            >
                              <input
                                type="checkbox"
                                checked={isActive}
                                onChange={() => {
                                  const newTypes = isActive
                                    ? track.acceptedTypes.filter((t) => t !== type)
                                    : [...track.acceptedTypes, type]
                                  if (newTypes.length > 0) {
                                    setTrackAcceptedTypes(track.id, newTypes)
                                  }
                                }}
                                className="w-3 h-3 accent-primary"
                              />
                              <Icon
                                className={cn(
                                  'w-3 h-3',
                                  type === 'video' && 'text-green-400',
                                  type === 'image' && 'text-blue-400',
                                )}
                              />
                              <span className="text-xs text-foreground capitalize">{type}</span>
                            </label>
                          )
                        })}
                        {/* Delete track option (only for non-essential tracks) */}
                        {!['a', 'b'].includes(track.type) && (
                          <>
                            <div className="h-px bg-border my-2" />
                            <button
                              onClick={() => {
                                pushState()
                                removeTrack(track.id)
                                setOpenTrackSettings(null)
                              }}
                              className="flex items-center gap-2 w-full ui-radius-sm py-1 px-1 text-destructive hover:bg-destructive/10"
                            >
                              <Trash2 className="w-3 h-3" />
                              <span className="text-xs">Delete Track</span>
                            </button>
                          </>
                        )}
                      </div>
                    </ElevatedSurface>,
                    document.body,
                  )}
              </div>
            ))}
            {/* Add Track button */}
            <div
              data-add-track-menu
              className="h-10 px-2 flex items-center justify-center border-b border-border relative"
            >
              <button
                onClick={(e) => {
                  positionMenu(e)
                  setShowAddTrackMenu(!showAddTrackMenu)
                }}
                className={cn(
                  'surface-control-elevation ui-radius-md flex items-center gap-1.5 border px-2 py-1 text-xs font-medium transition-colors',
                  showAddTrackMenu
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'surface-control text-muted-foreground hover:text-foreground',
                )}
                title="Add new track"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Track</span>
              </button>

              {/* Add track dropdown menu */}
              {showAddTrackMenu &&
                createPortal(
                  <ElevatedSurface asChild offset={1}>
                    <div
                      data-add-track-menu
                      style={{
                        ...menuPosition,
                        maxHeight: `calc(100vh - ${menuPosition.top + 8}px)`,
                      }}
                      className="ui-radius-md fixed overflow-y-auto z-50 border border-transparent min-w-[140px]"
                    >
                      <button
                        onClick={() => {
                          pushState()
                          addTrack('media')
                          setShowAddTrackMenu(false)
                        }}
                        className="w-full flex items-center gap-2 ui-radius-sm px-3 py-2 text-sm text-foreground surface-menu-item"
                      >
                        <Video className="w-4 h-4 text-green-400" />
                        <span>Media Track</span>
                      </button>
                      <button
                        onClick={() => {
                          pushState()
                          addTrack('audio')
                          setShowAddTrackMenu(false)
                        }}
                        className="w-full flex items-center gap-2 ui-radius-sm px-3 py-2 text-sm text-foreground surface-menu-item"
                      >
                        <Music className="w-4 h-4 text-blue-400" />
                        <span>Audio Track</span>
                      </button>
                      <button
                        onClick={() => {
                          pushState()
                          addTrack('text')
                          setShowAddTrackMenu(false)
                        }}
                        className="w-full flex items-center gap-2 ui-radius-sm px-3 py-2 text-sm text-foreground surface-menu-item"
                      >
                        <Type className="w-4 h-4 text-purple-400" />
                        <span>Text Track</span>
                      </button>
                    </div>
                  </ElevatedSurface>,
                  document.body,
                )}
            </div>
          </div>
        </div>
        {/* Timeline content */}
        <div
          data-timeline-scroll
          ref={containerRef}
          className="flex-1 overflow-auto relative"
          onPointerDown={handleMarqueeMouseDown}
        >
          <div className="relative" style={{ width: timelineWidth, minWidth: '100%' }}>
            {/* Time ruler */}
            <div
              data-time-ruler
              className="h-6 border-b border-border sticky top-0 z-30 bg-background"
            >
              {/* Loop region indicator (VID-003) */}
              {loopRegion && (
                <div
                  className="absolute top-0 h-full bg-primary/20 border-x-2 border-primary"
                  style={{
                    left: loopRegion.inPoint * pixelsPerSecond,
                    width: (loopRegion.outPoint - loopRegion.inPoint) * pixelsPerSecond,
                  }}
                />
              )}
              {/* TL-015: Adaptive time markers */}
              {timeMarkers.map((marker, index) => (
                <div
                  key={index}
                  className="absolute top-0 flex flex-col items-center"
                  style={{ left: marker.time * pixelsPerSecond }}
                >
                  <div
                    className={cn('w-px', marker.major ? 'h-3 bg-border' : 'h-1.5 bg-border/50')}
                  />
                  {marker.major && (
                    <span className="text-[10px] text-muted-foreground">
                      {formatMarkerTime(marker.time)}
                    </span>
                  )}
                </div>
              ))}

              {/* Markers (VID-006) */}
              {markers.map((marker) => (
                <div
                  key={marker.id}
                  className="absolute top-0 z-30 h-full group"
                  style={{ left: marker.time * pixelsPerSecond - 14 }}
                >
                  <button
                    className="inline-flex h-full w-7 items-start justify-center text-warning"
                    onClick={(e) => {
                      e.stopPropagation()
                      jumpToMarker(marker.id)
                    }}
                    aria-label={`Jump to marker ${marker.label}`}
                    title={`${marker.label} - ${formatTime(marker.time)}`}
                  >
                    <Flag className="w-3 h-3 fill-warning" />
                  </button>
                  <button
                    className="absolute left-full top-0 hidden h-7 w-7 items-center justify-center rounded-full bg-destructive p-0 group-hover:inline-flex group-focus-within:inline-flex"
                    onClick={(e) => {
                      e.stopPropagation()
                      removeMarker(marker.id)
                    }}
                    aria-label={`Remove marker ${marker.label}`}
                    title="Remove marker"
                  >
                    <X className="w-2 h-2 text-white" />
                  </button>
                </div>
              ))}
            </div>

            <TimelineDiffLane duration={duration} pixelsPerSecond={pixelsPerSecond} />

            {/* Tracks */}
            {tracks.map((track) => (
              <div
                key={track.id}
                data-track-id={track.id}
                data-track-drop-zone
                onDragOver={(e) => handleTrackDragOver(e, track.id)}
                onDragLeave={handleTrackDragLeave}
                onDrop={(e) => handleTrackDrop(e, track.id)}
                className={cn(
                  'h-12 md:h-16 border-b border-border relative transition-colors',
                  track.locked && 'opacity-50',
                  dragOverTrackId === track.id && 'bg-primary/10 border-primary/50',
                )}
              >
                {/* Drop indicator line */}
                {dragOverTrackId === track.id && dropIndicatorX !== null && (
                  <div
                    className="absolute top-0 bottom-0 w-0.5 bg-primary z-20 pointer-events-none"
                    style={{ left: dropIndicatorX }}
                  >
                    <div className="absolute -top-1 left-1/2 -translate-x-1/2 w-2 h-2 bg-primary rounded-full" />
                    <div className="absolute -bottom-1 left-1/2 -translate-x-1/2 w-2 h-2 bg-primary rounded-full" />
                  </div>
                )}
                {/* Clips - using memoized component for performance */}
                {track.clips.map((clip) => {
                  const media = getFile(clip.mediaId)
                  const displayed = trimPreview?.id === clip.id ? trimPreview : clip
                  const clipWidth = (displayed.endTime - displayed.startTime) * pixelsPerSecond
                  const visualStartTime =
                    trimPreview?.id === clip.id
                      ? trimPreview.startTime
                      : getClipPosition(clip.id, clip.startTime)
                  const clipLeft = visualStartTime * pixelsPerSecond
                  const isBeingDragged = isClipDragging(clip.id)
                  const isSelected = selectedClipId === clip.id || selectedClipIds.includes(clip.id)
                  // Overlap detection
                  const overlappingClips = getOverlappingClips(
                    track.id,
                    clip.startTime,
                    clip.endTime,
                    clip.id,
                  )
                  const hasOverlap = overlappingClips.length > 0

                  return (
                    <TimelineClip
                      key={clip.id}
                      clip={clip}
                      trackType={track.type as 'a' | 'b' | 'c' | 'audio'}
                      trackLocked={track.locked ?? false}
                      isSelected={isSelected}
                      isBeingDragged={isBeingDragged ?? false}
                      isSnapped={isClipSnapped(clip.id) ?? false}
                      hasOverlap={hasOverlap}
                      clipLeft={clipLeft}
                      clipWidth={clipWidth}
                      mediaName={media?.name}
                      mediaThumbnail={media?.thumbnail}
                      mediaType={media?.type}
                      waveformPeaks={media?.waveformPeaks}
                      showFilmstrip={showFilmstrip}
                      trimState={trimState}
                      onMouseDown={handleClipMouseDown}
                      onTrimMouseDown={handleTrimMouseDown}
                      onClick={(e, clipId) => {
                        e.stopPropagation()
                        if (consumeClick()) return
                        if (e.shiftKey) {
                          const ordered = tracks.flatMap((t) =>
                            [...t.clips].sort((a, b) => a.startTime - b.startTime),
                          )
                          const anchor = ordered.findIndex((c) => c.id === selectedClipId)
                          const end = ordered.findIndex((c) => c.id === clipId)
                          useTimelineStore
                            .getState()
                            .selectClips(
                              ordered
                                .slice(
                                  Math.min(anchor < 0 ? end : anchor, end),
                                  Math.max(anchor, end) + 1,
                                )
                                .map((c) => c.id),
                            )
                        } else if (e.ctrlKey || e.metaKey) {
                          toggleSelection(clipId)
                        } else {
                          selectClip(clipId)
                        }
                      }}
                      onContextMenu={(e, clipId, trackId) => {
                        e.preventDefault()
                        e.stopPropagation()
                        if (!selectedClipIds.includes(clipId)) selectClip(clipId)
                        setContextMenu({ x: e.clientX, y: e.clientY, clipId, trackId })
                      }}
                      onDelete={removeClip}
                    />
                  )
                })}
              </div>
            ))}

            {/* TL-004/TL-006: Snap indicator line for drag and trim */}
            {(() => {
              const dragSnapPoint = getSnapIndicator()
              const trimSnapPoint = getTrimSnapIndicator()
              const snapPoint = dragSnapPoint ?? trimSnapPoint
              if (snapPoint !== null) {
                return (
                  <div
                    className="absolute top-0 bottom-0 w-0.5 bg-warning z-15 pointer-events-none animate-pulse"
                    style={{ left: snapPoint * pixelsPerSecond }}
                  />
                )
              }
              return null
            })()}

            {/* Playhead */}
            <div
              ref={playheadRef}
              className="absolute top-0 bottom-0 w-0.5 bg-primary z-20 pointer-events-none"
              style={{ left: currentTime * pixelsPerSecond }}
            >
              <div
                data-playhead-head
                className="pointer-events-auto absolute -top-0 left-1/2 -translate-x-1/2 w-3 h-3 bg-primary rounded-b-sm"
              />
            </div>

            {/* TL-004: Marquee selection box */}
            {isSelecting && getSelectionBoxStyle() && (
              <div
                className="absolute border-2 border-primary bg-primary/10 pointer-events-none z-30"
                style={getSelectionBoxStyle() || undefined}
              />
            )}
          </div>
        </div>
      </div>

      {/* TL-013: Context Menu */}
      {contextMenu && (
        <ClipContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          clipId={contextMenu.clipId}
          trackId={contextMenu.trackId}
          onClose={() => setContextMenu(null)}
        />
      )}
    </div>
  )
}
