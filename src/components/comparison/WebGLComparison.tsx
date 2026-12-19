/**
 * WebGL Comparison Component
 * GPU-accelerated comparison with 26 analysis modes
 * WEBGL-001: Quantitative Metrics Overlay
 * WEBGL-002: Color Legend / Scale Bar
 * WEBGL-007: Zoom and Pan
 * WEBGL-008: A/B Flip Toggle
 */

import {
  BarChart3,
  Ruler,
  FlipHorizontal,
  ZoomIn,
  ZoomOut,
  RotateCcw,
  Crosshair,
  Camera,
  Copy,
  Scan,
  X,
  LineChart,
  FileText,
  Palette,
  AlertTriangle,
  Activity,
  Image,
  Video,
} from 'lucide-react'
import { useEffect, useRef, useCallback, useState, useMemo } from 'react'

import { useKeyboardShortcuts } from '../../hooks/useKeyboardShortcuts'
import { isPlainShortcut } from '../../lib/keyboardShortcuts'
import { SUPPORTED_MEDIA_ACCEPT } from '../../lib/media/fileTypes'
import {
  getVisualFrameDimensions,
  isPausedVisualFrameReady,
  isVideoFrameReady,
  type VideoFrameElement,
  type VisualFrameElement,
} from '../../lib/media/frameSource'
import { captureMediaImport } from '../../lib/media/importRequest'
import {
  generatePDFReport,
  downloadBlob,
  captureCanvasScreenshot,
} from '../../lib/screenshotExport'
import { getComparisonModeInfo } from '../../lib/webgl/comparison-shaders'
import { computeMetricsFromWebGLCanvas } from '../../lib/webgl/metricsComputation'
import { WebGLComparisonRenderer } from '../../lib/webgl/WebGLComparisonRenderer'
import { isMediaImportCurrent, useMediaStore } from '../../stores/mediaStore'
import { usePlaybackStore } from '../../stores/playbackStore'
import { useProjectStore } from '../../stores/projectStore'
import { useTimelineStore } from '../../stores/timelineStore'
import type { ROIRect } from '../../types'
import { VideoSurface } from '../media/VideoSurface'
import { HistogramPanel, ColorWheelPanel, GamutWarningOverlay } from '../scopes'
import { ElevatedSurface } from '../ui'
import { BatchComparison, BatchComparisonToggle } from './BatchComparison'
import { CustomShaderEditor, ShaderEditorToggle } from './CustomShaderEditor'
import { TemporalDiffGraph } from './TemporalDiffGraph'
import { WebGLPresetsPanel, PresetsToggle } from './WebGLPresetsPanel'
import { WebGLSplitView, SplitViewToggle } from './WebGLSplitView'

interface UploadedFrame {
  source: VisualFrameElement
  revision: string
}

export function WebGLComparison() {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const rendererRef = useRef<WebGLComparisonRenderer | null>(null)
  const videoARef = useRef<VideoFrameElement>(null)
  const videoBRef = useRef<VideoFrameElement>(null)
  const imgARef = useRef<HTMLImageElement>(null)
  const imgBRef = useRef<HTMLImageElement>(null)
  const requestDrawRef = useRef<() => void>(() => {})
  const requestDraw = useCallback(() => requestDrawRef.current(), [])
  const uploaded = useRef<Partial<Record<'A' | 'B', UploadedFrame>>>({})
  const metricsTimerRef = useRef<number>(0)
  const lastMetricsTimeRef = useRef<number>(0)

  const [mousePos, setMousePos] = useState({ x: 0.5, y: 0.5 })
  const [screenMousePos, setScreenMousePos] = useState({ x: 0, y: 0 })
  const [isSupported, setIsSupported] = useState(true)
  const [imagesLoaded, setImagesLoaded] = useState({ a: false, b: false })
  const [isDragging, setIsDragging] = useState(false)
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 })
  const [cursorPixelInfo, setCursorPixelInfo] = useState<{
    a: { r: number; g: number; b: number } | null
    b: { r: number; g: number; b: number } | null
  }>({ a: null, b: null })

  // WEBGL-004: ROI drawing state
  const [isDrawingROI, setIsDrawingROI] = useState(false)
  const [roiStart, setROIStart] = useState({ x: 0, y: 0 })
  const [tempROI, setTempROI] = useState<ROIRect | null>(null)

  // WEBGL-009: Temporal diff graph visibility (only for videos)
  const [showTemporalGraph, setShowTemporalGraph] = useState(false)

  // WEBGL-011: Split view visibility
  const [showSplitView, setShowSplitView] = useState(false)

  // WEBGL-015: Presets panel visibility
  const [showPresetsPanel, setShowPresetsPanel] = useState(false)

  // WEBGL-013: Batch comparison visibility
  const [showBatchComparison, setShowBatchComparison] = useState(false)

  // WEBGL-014: Custom shader editor visibility
  const [showShaderEditor, setShowShaderEditor] = useState(false)

  // SCOPE-008: Histogram panel visibility
  const [showHistogramPanel, setShowHistogramPanel] = useState(false)

  // SCOPE-009: Color wheel panel visibility
  const [showColorWheelPanel, setShowColorWheelPanel] = useState(false)

  // SCOPE-010: Gamut warning overlay visibility
  const [showGamutWarning, setShowGamutWarning] = useState(false)

  const {
    webglComparisonSettings,
    webglAnalysisMetrics,
    setWebGLAnalysisMetrics,
    toggleWebGLMetricsOverlay,
    toggleWebGLScaleBar,
    toggleWebGLFlipAB,
    toggleWebGLCursorInspector,
    setWebGLZoom,
    setWebGLPan,
    resetWebGLZoom,
    setROI,
    clearROI,
    toggleROIControls,
  } = useProjectStore()
  const { addFile } = useMediaStore()
  const { tracks, addClip } = useTimelineStore()
  // Subscribe to files to trigger re-renders when files are added/updated
  const mediaFiles = useMediaStore((state) => state.files)

  // File upload refs for empty state
  const fileInputRef = useRef<HTMLInputElement>(null)
  const currentUploadTarget = useRef<{ track: 'a' | 'b' } | null>(null)
  const { currentTime, isPlaying } = usePlaybackStore()

  // Get active media from tracks
  const trackA = tracks.find((t) => t.type === 'a')
  const trackB = tracks.find((t) => t.type === 'b')

  // Get first clip for display
  const firstClipA = trackA?.clips[0] || null
  const firstClipB = trackB?.clips[0] || null

  // Find clip that contains current time for proper sync
  const activeClipA = useMemo(() => {
    if (!trackA) return null
    return trackA.clips.find((c) => currentTime >= c.startTime && currentTime < c.endTime) || null
  }, [trackA, currentTime])

  const activeClipB = useMemo(() => {
    if (!trackB) return null
    return trackB.clips.find((c) => currentTime >= c.startTime && currentTime < c.endTime) || null
  }, [trackB, currentTime])

  // Get media files - use active clip (clip at current time), fallback to first clip
  const displayClipA = activeClipA || firstClipA
  const displayClipB = activeClipB || firstClipB
  const rawMediaA = displayClipA ? mediaFiles.find((f) => f.id === displayClipA.mediaId) : null
  const rawMediaB = displayClipB ? mediaFiles.find((f) => f.id === displayClipB.mediaId) : null
  // Only use media that is ready (has URL) and is image or video type
  const stableMediaA =
    rawMediaA?.type === 'video' || rawMediaA?.type === 'image'
      ? rawMediaA.url
        ? rawMediaA
        : null
      : null
  const stableMediaB =
    rawMediaB?.type === 'video' || rawMediaB?.type === 'image'
      ? rawMediaB.url
        ? rawMediaB
        : null
      : null

  // WEBGL-008: A/B Flip - only affects which source maps to which WebGL texture
  // Video elements keep stable src, we just swap which ref maps to which texture
  const mediaA = webglComparisonSettings.flipAB ? stableMediaB : stableMediaA
  const mediaB = webglComparisonSettings.flipAB ? stableMediaA : stableMediaB

  // Initialize renderer
  useEffect(() => {
    if (!canvasRef.current || !containerRef.current) return

    const container = containerRef.current
    const canvas = canvasRef.current
    let isCleanedUp = false
    let retryCount = 0

    // Function to initialize renderer with proper dimensions
    const initRenderer = () => {
      if (isCleanedUp) return

      const rect = container.getBoundingClientRect()
      let width = rect.width
      let height = rect.height

      // If container has no dimensions, try again (max 10 retries)
      if ((width <= 0 || height <= 0) && retryCount < 10) {
        retryCount++
        setTimeout(initRenderer, 100)
        return
      }

      if (!WebGLComparisonRenderer.isSupported()) {
        setIsSupported(false)
        return
      }

      // Set canvas dimensions with minimum
      width = Math.max(Math.round(width), 640)
      height = Math.max(Math.round(height), 480)

      canvas.width = width
      canvas.height = height

      const renderer = new WebGLComparisonRenderer(canvas)
      rendererRef.current = renderer
      uploaded.current = {}

      renderer.setMode(useProjectStore.getState().webglComparisonSettings.mode)
      requestDraw()
    }

    // Wait a frame to ensure container is laid out
    const timeoutId = setTimeout(initRenderer, 50)

    return () => {
      isCleanedUp = true
      clearTimeout(timeoutId)
      if (rendererRef.current) {
        rendererRef.current.dispose()
        rendererRef.current = null
      }
    }
  }, [requestDraw])

  // Update mode when settings change
  useEffect(() => {
    if (rendererRef.current) {
      rendererRef.current.setMode(webglComparisonSettings.mode)
      requestDraw()
    }
  }, [webglComparisonSettings.mode, requestDraw])

  // Handle resize
  useEffect(() => {
    const container = containerRef.current
    const canvas = canvasRef.current
    if (!container || !canvas) return

    const resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return

      const { width, height } = entry.contentRect

      // Validate dimensions before setting
      if (width <= 0 || height <= 0) {
        console.log(
          '[WebGL Component] ResizeObserver skipping invalid dimensions:',
          width,
          'x',
          height,
        )
        return
      }

      // Round to integers
      const w = Math.round(width)
      const h = Math.round(height)

      // Only update if renderer exists and dimensions changed
      if (rendererRef.current) {
        rendererRef.current.resize(w, h)
        requestDraw()
      } else {
        // If no renderer yet, just set canvas dimensions
        canvas.width = Math.max(w, 100)
        canvas.height = Math.max(h, 100)
      }
    })

    resizeObserver.observe(container)
    return () => resizeObserver.disconnect()
  }, [requestDraw])

  // Render function - uses stable media sources, flipAB only swaps texture assignment
  const render = useCallback(() => {
    const renderer = rendererRef.current
    if (!renderer) return

    // Get current settings from store to avoid stale closure issues
    const settings = useProjectStore.getState().webglComparisonSettings
    const flipAB = settings.flipAB

    // Determine which video/image ref maps to which texture based on flipAB
    // Video elements always have stable sources, we just swap texture assignment
    const textureASource = flipAB ? videoBRef.current : videoARef.current
    const textureBSource = flipAB ? videoARef.current : videoBRef.current
    const imgASource = flipAB ? imgBRef.current : imgARef.current
    const imgBSource = flipAB ? imgARef.current : imgBRef.current
    const mediaForA = flipAB ? stableMediaB : stableMediaA
    const mediaForB = flipAB ? stableMediaA : stableMediaB
    const sourceA = mediaForA?.type === 'video' ? textureASource : imgASource
    const sourceB = mediaForB?.type === 'video' ? textureBSource : imgBSource
    const playback = usePlaybackStore.getState()
    const clipA = flipAB ? activeClipB : activeClipA
    const clipB = flipAB ? activeClipA : activeClipB
    if (
      !playback.isPlaying &&
      ((clipA &&
        (!sourceA ||
          !isPausedVisualFrameReady(sourceA, clipA, playback.currentTime, playback.onFrameGrid))) ||
        (clipB &&
          (!sourceB ||
            !isPausedVisualFrameReady(sourceB, clipB, playback.currentTime, playback.onFrameGrid))))
    ) {
      renderer.clear()
      return
    }

    updateInputTexture(renderer, uploaded.current, 'A', sourceA, playback.isPlaying)
    updateInputTexture(renderer, uploaded.current, 'B', sourceB, playback.isPlaying)

    // Get media dimensions for aspect ratio correction
    let textureAWidth = 1920,
      textureAHeight = 1080
    let textureBWidth = 1920,
      textureBHeight = 1080

    if (mediaForA?.type === 'video' && textureASource) {
      const dimensions = getVisualFrameDimensions(textureASource)
      textureAWidth = dimensions.width || 1920
      textureAHeight = dimensions.height || 1080
    } else if (mediaForA?.type === 'image' && imgASource) {
      textureAWidth = imgASource.naturalWidth || 1920
      textureAHeight = imgASource.naturalHeight || 1080
    } else if (mediaForA?.width && mediaForA?.height) {
      textureAWidth = mediaForA.width
      textureAHeight = mediaForA.height
    }

    if (mediaForB?.type === 'video' && textureBSource) {
      const dimensions = getVisualFrameDimensions(textureBSource)
      textureBWidth = dimensions.width || 1920
      textureBHeight = dimensions.height || 1080
    } else if (mediaForB?.type === 'image' && imgBSource) {
      textureBWidth = imgBSource.naturalWidth || 1920
      textureBHeight = imgBSource.naturalHeight || 1080
    } else if (mediaForB?.width && mediaForB?.height) {
      textureBWidth = mediaForB.width
      textureBHeight = mediaForB.height
    }

    // Render with current settings (read fresh from store)
    renderer.render({
      amplification: settings.amplification,
      threshold: settings.threshold,
      opacity: settings.opacity,
      blockSize: settings.blockSize,
      loupeSize: settings.loupeSize,
      loupeZoom: settings.loupeZoom,
      checkerSize: settings.checkerSize,
      mouseX: mousePos.x,
      mouseY: mousePos.y,
      textureAWidth,
      textureAHeight,
      textureBWidth,
      textureBHeight,
    })
  }, [stableMediaA, stableMediaB, activeClipA, activeClipB, mousePos])

  const animated = ['video-flicker', 'exposure-zebra', 'exposure-zebra-compare'].includes(
    webglComparisonSettings.mode,
  )
  useEffect(() => {
    if (!isSupported) return
    let pending: number | null = null
    const schedule = () => {
      if (pending !== null) return
      pending = requestAnimationFrame(() => {
        pending = null
        render()
        if (isPlaying || animated) schedule()
      })
    }
    requestDrawRef.current = schedule
    schedule()
    return () => {
      requestDrawRef.current = () => {}
      if (pending !== null) cancelAnimationFrame(pending)
    }
  }, [render, isPlaying, animated, isSupported])

  useEffect(() => {
    requestDraw()
    document.addEventListener('visibilitychange', requestDraw)
    return () => document.removeEventListener('visibilitychange', requestDraw)
  }, [requestDraw, webglComparisonSettings, imagesLoaded])

  // WEBGL-001: Compute metrics periodically (every 500ms)
  // Uses stable media sources and respects flipAB for correct A/B mapping
  useEffect(() => {
    if (!webglComparisonSettings.showMetricsOverlay) {
      return
    }

    const computeMetrics = () => {
      const now = Date.now()
      // Only compute every 500ms to avoid performance issues
      if (now - lastMetricsTimeRef.current < 500) {
        metricsTimerRef.current = requestAnimationFrame(computeMetrics)
        return
      }
      lastMetricsTimeRef.current = now

      // Get current flipAB state
      const flipAB = useProjectStore.getState().webglComparisonSettings.flipAB

      // Get source elements - respect flipAB for correct A/B mapping
      let sourceA: VisualFrameElement | null = null
      let sourceB: VisualFrameElement | null = null

      const mediaForA = flipAB ? stableMediaB : stableMediaA
      const mediaForB = flipAB ? stableMediaA : stableMediaB
      const videoRefA = flipAB ? videoBRef : videoARef
      const videoRefB = flipAB ? videoARef : videoBRef
      const imgRefA = flipAB ? imgBRef : imgARef
      const imgRefB = flipAB ? imgARef : imgBRef
      const imgLoadedA = flipAB ? imagesLoaded.b : imagesLoaded.a
      const imgLoadedB = flipAB ? imagesLoaded.a : imagesLoaded.b

      if (
        mediaForA?.type === 'video' &&
        videoRefA.current &&
        isVideoFrameReady(videoRefA.current)
      ) {
        sourceA = videoRefA.current
      } else if (mediaForA?.type === 'image' && imgRefA.current && imgLoadedA) {
        sourceA = imgRefA.current
      }

      if (
        mediaForB?.type === 'video' &&
        videoRefB.current &&
        isVideoFrameReady(videoRefB.current)
      ) {
        sourceB = videoRefB.current
      } else if (mediaForB?.type === 'image' && imgRefB.current && imgLoadedB) {
        sourceB = imgRefB.current
      }

      if (sourceA && sourceB && rendererRef.current) {
        const gl = (rendererRef.current as unknown as { gl: WebGLRenderingContext | null }).gl
        if (gl) {
          const metrics = computeMetricsFromWebGLCanvas(
            gl,
            canvasRef.current?.width || 640,
            canvasRef.current?.height || 480,
            sourceA,
            sourceB,
            Math.round(webglComparisonSettings.threshold * 255),
            webglComparisonSettings.roi, // WEBGL-004: Pass ROI for localized metrics
          )
          setWebGLAnalysisMetrics(metrics)
        }
      }

      metricsTimerRef.current = requestAnimationFrame(computeMetrics)
    }

    metricsTimerRef.current = requestAnimationFrame(computeMetrics)

    return () => {
      if (metricsTimerRef.current) {
        cancelAnimationFrame(metricsTimerRef.current)
      }
    }
  }, [
    webglComparisonSettings.showMetricsOverlay,
    webglComparisonSettings.threshold,
    webglComparisonSettings.roi,
    stableMediaA,
    stableMediaB,
    imagesLoaded,
    setWebGLAnalysisMetrics,
  ])

  // Handle mouse move for interactive modes
  const handleMouseMove = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const rect = e.currentTarget.getBoundingClientRect()
      const x = (e.clientX - rect.left) / rect.width
      const y = 1.0 - (e.clientY - rect.top) / rect.height // Flip Y for WebGL
      const yScreen = (e.clientY - rect.top) / rect.height // Normal Y for ROI
      setMousePos({ x, y })
      setScreenMousePos({
        x: Math.min(e.clientX - rect.left + 20, (containerRef.current?.offsetWidth || 400) - 180),
        y: Math.min(e.clientY - rect.top + 20, (containerRef.current?.offsetHeight || 300) - 120),
      })

      // WEBGL-004: Handle ROI drawing
      if (isDrawingROI) {
        const roiX = Math.min(roiStart.x, x)
        const roiY = Math.min(roiStart.y, yScreen)
        const roiWidth = Math.abs(x - roiStart.x)
        const roiHeight = Math.abs(yScreen - roiStart.y)
        setTempROI({ x: roiX, y: roiY, width: roiWidth, height: roiHeight })
        return
      }

      // WEBGL-007: Handle pan dragging
      if (isDragging && webglComparisonSettings.webglZoom > 1) {
        const dx = (e.clientX - dragStart.x) / rect.width
        const dy = (e.clientY - dragStart.y) / rect.height
        setWebGLPan(
          webglComparisonSettings.webglPanX + dx * 2,
          webglComparisonSettings.webglPanY - dy * 2,
        )
        setDragStart({ x: e.clientX, y: e.clientY })
      }

      // WEBGL-003: Sample pixel values at cursor position
      // Use stable sources with flipAB handling for correct A/B mapping
      if (webglComparisonSettings.showCursorInspector) {
        const sampleCanvas = document.createElement('canvas')
        sampleCanvas.width = 1
        sampleCanvas.height = 1
        const ctx = sampleCanvas.getContext('2d')

        if (ctx) {
          let pixelA: { r: number; g: number; b: number } | null = null
          let pixelB: { r: number; g: number; b: number } | null = null

          // Respect flipAB for correct A/B mapping
          const flipAB = webglComparisonSettings.flipAB
          const mediaForA = flipAB ? stableMediaB : stableMediaA
          const mediaForB = flipAB ? stableMediaA : stableMediaB
          const videoRefA = flipAB ? videoBRef : videoARef
          const videoRefB = flipAB ? videoARef : videoBRef
          const imgRefA = flipAB ? imgBRef : imgARef
          const imgRefB = flipAB ? imgARef : imgBRef

          // Sample from source A
          const sourceA =
            mediaForA?.type === 'video'
              ? videoRefA.current
              : mediaForA?.type === 'image'
                ? imgRefA.current
                : null
          if (sourceA) {
            const { width: srcWidth, height: srcHeight } = getVisualFrameDimensions(sourceA)
            ctx.drawImage(sourceA, x * srcWidth, (1 - y) * srcHeight, 1, 1, 0, 0, 1, 1)
            const data = ctx.getImageData(0, 0, 1, 1).data
            pixelA = { r: data[0], g: data[1], b: data[2] }
          }

          // Sample from source B
          const sourceB =
            mediaForB?.type === 'video'
              ? videoRefB.current
              : mediaForB?.type === 'image'
                ? imgRefB.current
                : null
          if (sourceB) {
            const { width: srcWidth, height: srcHeight } = getVisualFrameDimensions(sourceB)
            ctx.drawImage(sourceB, x * srcWidth, (1 - y) * srcHeight, 1, 1, 0, 0, 1, 1)
            const data = ctx.getImageData(0, 0, 1, 1).data
            pixelB = { r: data[0], g: data[1], b: data[2] }
          }

          setCursorPixelInfo({ a: pixelA, b: pixelB })
        }
      }
    },
    [
      isDragging,
      dragStart,
      isDrawingROI,
      roiStart,
      webglComparisonSettings.webglZoom,
      webglComparisonSettings.webglPanX,
      webglComparisonSettings.webglPanY,
      webglComparisonSettings.showCursorInspector,
      webglComparisonSettings.flipAB,
      setWebGLPan,
      stableMediaA,
      stableMediaB,
    ],
  )

  // WEBGL-007: Handle mouse wheel for zoom
  const handleWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      e.preventDefault()
      const delta = e.deltaY > 0 ? -0.5 : 0.5
      setWebGLZoom(webglComparisonSettings.webglZoom + delta)
    },
    [webglComparisonSettings.webglZoom, setWebGLZoom],
  )

  // WEBGL-007: Handle mouse down for pan / WEBGL-004: Handle mouse down for ROI
  const handleMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const rect = e.currentTarget.getBoundingClientRect()
      const x = (e.clientX - rect.left) / rect.width
      const y = (e.clientY - rect.top) / rect.height

      // WEBGL-004: Start ROI drawing if ROI controls are enabled
      if (webglComparisonSettings.showROIControls) {
        setIsDrawingROI(true)
        setROIStart({ x, y })
        setTempROI({ x, y, width: 0, height: 0 })
        return
      }

      // WEBGL-007: Start panning if zoomed
      if (webglComparisonSettings.webglZoom > 1) {
        setIsDragging(true)
        setDragStart({ x: e.clientX, y: e.clientY })
      }
    },
    [webglComparisonSettings.webglZoom, webglComparisonSettings.showROIControls],
  )

  // WEBGL-007: Handle mouse up / WEBGL-004: Commit ROI
  const handleMouseUp = useCallback(() => {
    // WEBGL-004: Commit ROI if drawing
    if (isDrawingROI && tempROI) {
      // Only set ROI if it has a reasonable size (more than 1% in each dimension)
      if (tempROI.width > 0.01 && tempROI.height > 0.01) {
        setROI(tempROI)
      }
      setIsDrawingROI(false)
      setTempROI(null)
      return
    }

    setIsDragging(false)
  }, [isDrawingROI, tempROI, setROI])

  // WEBGL-007: Handle double click to reset zoom
  const handleDoubleClick = useCallback(() => {
    resetWebGLZoom()
  }, [resetWebGLZoom])

  useKeyboardShortcuts('webgl-compare', (e) => {
    if (e.code === 'KeyG' && isPlainShortcut(e)) {
      e.preventDefault()
      setShowGamutWarning((prev) => !prev)
    }
  })

  // WEBGL-005: Export Analysis Screenshot
  const exportScreenshot = useCallback(
    async (copyToClipboard: boolean = false) => {
      if (!canvasRef.current || !containerRef.current) return

      // Create a canvas that includes the WebGL content and overlays
      const exportCanvas = document.createElement('canvas')
      const scale = 2 // 2x resolution for quality
      const width = containerRef.current.offsetWidth * scale
      const height = containerRef.current.offsetHeight * scale
      exportCanvas.width = width
      exportCanvas.height = height

      const ctx = exportCanvas.getContext('2d')
      if (!ctx) return

      // Draw the WebGL canvas
      ctx.drawImage(canvasRef.current, 0, 0, width, height)

      // Get mode info for label
      const currentModeInfo = getComparisonModeInfo(webglComparisonSettings.mode)

      // Draw mode indicator
      ctx.fillStyle = 'rgba(0, 0, 0, 0.7)'
      ctx.fillRect(16 * scale, 16 * scale, 200 * scale, 30 * scale)
      ctx.fillStyle = '#888888'
      ctx.font = `${14 * scale}px system-ui`
      ctx.fillText('Mode: ', 24 * scale, 36 * scale)
      ctx.fillStyle = '#cddc39'
      ctx.fillText(currentModeInfo?.label || webglComparisonSettings.mode, 70 * scale, 36 * scale)

      // Draw metrics if visible
      if (webglComparisonSettings.showMetricsOverlay && webglAnalysisMetrics) {
        const metricsX = width - 200 * scale
        ctx.fillStyle = 'rgba(0, 0, 0, 0.8)'
        ctx.fillRect(metricsX, 16 * scale, 180 * scale, 140 * scale)

        ctx.fillStyle = '#888888'
        ctx.font = `bold ${10 * scale}px system-ui`
        ctx.fillText('ANALYSIS METRICS', metricsX + 16 * scale, 36 * scale)

        ctx.font = `${12 * scale}px monospace`
        const metrics = [
          { label: 'SSIM:', value: webglAnalysisMetrics.ssim.toFixed(4) },
          { label: 'Delta E:', value: webglAnalysisMetrics.deltaE.toFixed(2) },
          { label: 'Diff Pixels:', value: `${webglAnalysisMetrics.diffPixelPercent.toFixed(1)}%` },
          { label: 'Peak Diff:', value: webglAnalysisMetrics.peakDifference.toFixed(0) },
          { label: 'Mean Diff:', value: webglAnalysisMetrics.meanDifference.toFixed(1) },
        ]

        metrics.forEach((m, i) => {
          ctx.fillStyle = '#888888'
          ctx.fillText(m.label, metricsX + 16 * scale, (56 + i * 20) * scale)
          ctx.fillStyle = '#ffffff'
          ctx.fillText(m.value, metricsX + 100 * scale, (56 + i * 20) * scale)
        })
      }

      // Draw timestamp
      ctx.fillStyle = 'rgba(0, 0, 0, 0.7)'
      ctx.fillRect(16 * scale, height - 46 * scale, 250 * scale, 30 * scale)
      ctx.fillStyle = '#888888'
      ctx.font = `${12 * scale}px system-ui`
      ctx.fillText(
        `DualView Analysis • ${new Date().toISOString().replace('T', ' ').slice(0, 19)}`,
        24 * scale,
        height - 26 * scale,
      )

      // Export
      if (copyToClipboard) {
        try {
          const blob = await new Promise<Blob | null>((resolve) => {
            exportCanvas.toBlob(resolve, 'image/png')
          })
          if (blob) {
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
          }
        } catch (err) {
          console.error('Failed to copy to clipboard:', err)
        }
      } else {
        const link = document.createElement('a')
        link.download = `dualview-analysis-${webglComparisonSettings.mode}-${Date.now()}.png`
        link.href = exportCanvas.toDataURL('image/png')
        link.click()
      }
    },
    [webglComparisonSettings, webglAnalysisMetrics],
  )

  // WEBGL-010: Export PDF Analysis Report
  const exportPDFReport = useCallback(async () => {
    if (!canvasRef.current) return

    // Get mode info for the report
    const currentModeInfo = getComparisonModeInfo(webglComparisonSettings.mode)

    // Capture screenshot for the PDF
    const screenshotBlob = await captureCanvasScreenshot(canvasRef.current, 'png')
    if (!screenshotBlob) return

    // Format file size helper
    const formatSize = (bytes?: number) => {
      if (!bytes) return 'Unknown'
      if (bytes < 1024) return `${bytes} B`
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
      return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    }

    // Generate PDF
    const pdfBlob = await generatePDFReport({
      title: 'DualView WebGL Analysis Report',
      includeMetadata: true,
      includeAnnotations: false,
      includeSettings: true,
      screenshotBlob,
      comparisonMode: 'webgl-compare',
      webglMode: currentModeInfo?.label || webglComparisonSettings.mode,
      threshold: webglComparisonSettings.threshold,
      mediaA: mediaA
        ? {
            name: mediaA.name,
            type: mediaA.type,
            size: formatSize(mediaA.file?.size),
            dimensions:
              mediaA.width && mediaA.height ? `${mediaA.width}×${mediaA.height}` : undefined,
          }
        : undefined,
      mediaB: mediaB
        ? {
            name: mediaB.name,
            type: mediaB.type,
            size: formatSize(mediaB.file?.size),
            dimensions:
              mediaB.width && mediaB.height ? `${mediaB.width}×${mediaB.height}` : undefined,
          }
        : undefined,
      webglMetrics: webglAnalysisMetrics
        ? {
            ssim: webglAnalysisMetrics.ssim,
            deltaE: webglAnalysisMetrics.deltaE,
            diffPixelPercent: webglAnalysisMetrics.diffPixelPercent,
            peakDifference: webglAnalysisMetrics.peakDifference,
            meanDifference: webglAnalysisMetrics.meanDifference,
            passPixelCount: webglAnalysisMetrics.passPixelCount,
            failPixelCount: webglAnalysisMetrics.failPixelCount,
            totalPixelCount: webglAnalysisMetrics.totalPixelCount,
          }
        : undefined,
    })

    // Download
    downloadBlob(pdfBlob, `dualview-analysis-report-${Date.now()}.pdf`)
  }, [webglComparisonSettings, webglAnalysisMetrics, mediaA, mediaB])

  // Handle image load
  const handleImageALoad = useCallback(() => {
    setImagesLoaded((prev) => ({ ...prev, a: true }))
  }, [])

  const handleImageBLoad = useCallback(() => {
    setImagesLoaded((prev) => ({ ...prev, b: true }))
  }, [])

  // Handle file upload for empty state
  const handleUpload = useCallback(
    async (files: FileList | null, targetTrack: 'a' | 'b') => {
      if (!files || files.length === 0) return

      const request = captureMediaImport()
      const file = files[0]
      try {
        const mediaFile = await addFile(file, request)
        if (!isMediaImportCurrent(mediaFile, request)) return
        // Get fresh track references from the store to avoid stale closures
        const currentTracks = useTimelineStore.getState().tracks
        const track = currentTracks.find((t) => t.type === targetTrack)

        if (track) {
          const duration = mediaFile.duration || 10
          addClip(track.id, mediaFile.id, 0, duration)
        }
      } catch (error) {
        console.error('Failed to upload media:', error)
      }
    },
    [addFile, addClip],
  )

  // Trigger file input
  const triggerUpload = useCallback((track: 'a' | 'b') => {
    currentUploadTarget.current = { track }
    if (fileInputRef.current) {
      fileInputRef.current.click()
    }
  }, [])

  // Handle file input change
  const handleFileChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      if (currentUploadTarget.current) {
        handleUpload(e.target.files, currentUploadTarget.current.track)
        e.target.value = '' // Reset for re-upload
      }
    },
    [handleUpload],
  )

  // Get current mode info
  const modeInfo = getComparisonModeInfo(webglComparisonSettings.mode)

  if (!isSupported) {
    return (
      <div className="w-full h-full flex items-center justify-center bg-surface">
        <div className="text-center p-8">
          <div className="text-4xl mb-4">⚠️</div>
          <h3 className="mb-2 text-xl font-bold text-foreground">WebGL Not Supported</h3>
          <p className="text-muted-foreground">
            Your browser doesn't support WebGL, which is required for GPU-accelerated comparison
            modes.
          </p>
          <p className="mt-2 text-sm text-muted-foreground/80">
            Try using a modern browser like Chrome, Firefox, or Edge.
          </p>
        </div>
      </div>
    )
  }

  if (!mediaA && !mediaB) {
    return (
      <div className="w-full h-full flex items-center justify-center bg-surface p-4">
        <div className="text-center max-w-2xl w-full">
          {/* Hidden file input */}
          <input
            ref={fileInputRef}
            type="file"
            accept={SUPPORTED_MEDIA_ACCEPT}
            className="hidden"
            onChange={handleFileChange}
          />

          <h2 className="mb-1 text-lg font-semibold text-foreground">Difference Mode</h2>
          <p className="mb-4 text-xs text-muted-foreground">
            Upload images or videos to compare with advanced analysis
          </p>

          {/* Upload sections for Track A and Track B */}
          <div className="grid grid-cols-2 gap-4">
            {/* Track A Upload */}
            <div className="surface-control-elevation ui-radius-lg border border-compare-a/30 bg-surface-alt p-3">
              <div className="flex items-center gap-2 mb-3">
                <div className="ui-radius-sm flex h-6 w-6 items-center justify-center bg-compare-a/20">
                  <span className="text-xs font-bold text-compare-a">A</span>
                </div>
                <span className="text-sm font-medium text-compare-a">Media A</span>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  onClick={() => triggerUpload('a')}
                  className="surface-control ui-radius-md flex flex-col items-center gap-1 border p-3 text-muted-foreground transition-all hover:text-foreground"
                >
                  <Image className="h-5 w-5" />
                  <span className="text-[10px] font-medium">Image</span>
                </button>
                <button
                  onClick={() => triggerUpload('a')}
                  className="surface-control ui-radius-md flex flex-col items-center gap-1 border p-3 text-muted-foreground transition-all hover:text-foreground"
                >
                  <Video className="h-5 w-5" />
                  <span className="text-[10px] font-medium">Video</span>
                </button>
              </div>
            </div>

            {/* Track B Upload */}
            <div className="surface-control-elevation ui-radius-lg border border-compare-b/30 bg-surface-alt p-3">
              <div className="flex items-center gap-2 mb-3">
                <div className="ui-radius-sm flex h-6 w-6 items-center justify-center bg-compare-b/20">
                  <span className="text-xs font-bold text-compare-b">B</span>
                </div>
                <span className="text-sm font-medium text-compare-b">Media B</span>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  onClick={() => triggerUpload('b')}
                  className="surface-control ui-radius-md flex flex-col items-center gap-1 border p-3 text-muted-foreground transition-all hover:text-foreground"
                >
                  <Image className="h-5 w-5" />
                  <span className="text-[10px] font-medium">Image</span>
                </button>
                <button
                  onClick={() => triggerUpload('b')}
                  className="surface-control ui-radius-md flex flex-col items-center gap-1 border p-3 text-muted-foreground transition-all hover:text-foreground"
                >
                  <Video className="h-5 w-5" />
                  <span className="text-[10px] font-medium">Video</span>
                </button>
              </div>
            </div>
          </div>

          <p className="mt-3 text-[10px] text-muted-foreground">
            Current mode:{' '}
            <span className="text-primary">{modeInfo?.label || webglComparisonSettings.mode}</span>
          </p>
        </div>
      </div>
    )
  }

  return (
    <div
      ref={containerRef}
      className="w-full h-full relative bg-black overflow-hidden"
      onMouseMove={handleMouseMove}
      onWheel={handleWheel}
      onMouseDown={handleMouseDown}
      onMouseUp={handleMouseUp}
      onMouseLeave={handleMouseUp}
      onDoubleClick={handleDoubleClick}
      style={{
        cursor: isDrawingROI
          ? 'crosshair'
          : webglComparisonSettings.showROIControls
            ? 'crosshair'
            : isDragging
              ? 'grabbing'
              : webglComparisonSettings.webglZoom > 1
                ? 'grab'
                : 'default',
      }}
    >
      {/* 非表示の動画では提示通知が途絶えても、デコード済みフレームで描画と計測を更新する。 */}
      {stableMediaA?.type === 'video' && (
        <VideoSurface
          ref={videoARef}
          media={stableMediaA}
          clip={activeClipA || firstClipA}
          className="hidden"
          dataTrack="a"
          frameReadyMode="decoded"
          onFrameReady={requestDraw}
        />
      )}
      {stableMediaB?.type === 'video' && (
        <VideoSurface
          ref={videoBRef}
          media={stableMediaB}
          clip={activeClipB || firstClipB}
          className="hidden"
          dataTrack="b"
          frameReadyMode="decoded"
          onFrameReady={requestDraw}
        />
      )}

      {/* Hidden image elements for texture sources - STABLE sources */}
      {stableMediaA?.type === 'image' && (
        <img
          ref={imgARef}
          src={stableMediaA.url}
          className="hidden"
          onLoad={handleImageALoad}
          alt=""
        />
      )}
      {stableMediaB?.type === 'image' && (
        <img
          ref={imgBRef}
          src={stableMediaB.url}
          className="hidden"
          onLoad={handleImageBLoad}
          alt=""
        />
      )}

      {/* WebGL Canvas */}
      <canvas
        ref={canvasRef}
        data-testid="webgl-analysis"
        className="w-full h-full"
        style={{
          minWidth: '640px',
          minHeight: '480px',
          transform: `scale(${webglComparisonSettings.webglZoom}) translate(${(webglComparisonSettings.webglPanX * 50) / webglComparisonSettings.webglZoom}%, ${(-webglComparisonSettings.webglPanY * 50) / webglComparisonSettings.webglZoom}%)`,
          transformOrigin: 'center center',
        }}
      />

      {/* Mode indicator */}
      <div className="surface-control-elevation ui-radius-md absolute top-4 left-4 border border-border/40 bg-surface-alt/85 px-3 py-1.5 text-sm backdrop-blur-sm">
        <span className="text-muted-foreground">Mode:</span>
        <span className="ml-2 font-medium text-primary">
          {modeInfo?.label || webglComparisonSettings.mode}
        </span>
        {webglComparisonSettings.flipAB && <span className="ml-2 text-primary">(A/B Flipped)</span>}
      </div>

      {/* WEBGL-001: Metrics Overlay */}
      {webglComparisonSettings.showMetricsOverlay && webglAnalysisMetrics && (
        <div className="surface-control-elevation ui-radius-md absolute top-4 right-4 border border-border/40 bg-surface-alt/90 px-4 py-3 text-sm font-mono backdrop-blur-sm">
          <div className="mb-2 text-xs font-semibold uppercase tracking-wider text-foreground">
            Analysis Metrics
          </div>
          <div className="space-y-1">
            <div className="flex justify-between gap-4">
              <span className="text-muted-foreground">SSIM:</span>
              <span
                className={`font-mono ${
                  webglAnalysisMetrics.ssim > 0.95
                    ? 'text-success'
                    : webglAnalysisMetrics.ssim > 0.8
                      ? 'text-warning'
                      : 'text-destructive'
                }`}
              >
                {webglAnalysisMetrics.ssim.toFixed(4)}
              </span>
            </div>
            <div className="flex justify-between gap-4">
              <span className="text-muted-foreground">Delta E:</span>
              <span
                className={`font-mono ${
                  webglAnalysisMetrics.deltaE < 1
                    ? 'text-success'
                    : webglAnalysisMetrics.deltaE < 5
                      ? 'text-warning'
                      : 'text-destructive'
                }`}
              >
                {webglAnalysisMetrics.deltaE.toFixed(2)}
              </span>
            </div>
            <div className="flex justify-between gap-4">
              <span className="text-muted-foreground">Diff Pixels:</span>
              <span
                className={`font-mono ${
                  webglAnalysisMetrics.diffPixelPercent < 1
                    ? 'text-success'
                    : webglAnalysisMetrics.diffPixelPercent < 10
                      ? 'text-warning'
                      : 'text-destructive'
                }`}
              >
                {webglAnalysisMetrics.diffPixelPercent.toFixed(1)}%
              </span>
            </div>
            <div className="flex justify-between gap-4">
              <span className="text-muted-foreground">Peak Diff:</span>
              <span className="font-mono text-foreground">
                {webglAnalysisMetrics.peakDifference.toFixed(0)}
              </span>
            </div>
            <div className="flex justify-between gap-4">
              <span className="text-muted-foreground">Mean Diff:</span>
              <span className="font-mono text-foreground">
                {webglAnalysisMetrics.meanDifference.toFixed(1)}
              </span>
            </div>
            {/* WEBGL-006: Threshold Pass/Fail Stats */}
            <div className="border-t border-border mt-2 pt-2">
              <div className="flex justify-between gap-4">
                <span className="text-muted-foreground">Pass:</span>
                <span className="font-mono text-success">
                  {webglAnalysisMetrics.passPixelCount.toLocaleString()} (
                  {(
                    (webglAnalysisMetrics.passPixelCount / webglAnalysisMetrics.totalPixelCount) *
                    100
                  ).toFixed(1)}
                  %)
                </span>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-muted-foreground">Fail:</span>
                <span className="font-mono text-destructive">
                  {webglAnalysisMetrics.failPixelCount.toLocaleString()} (
                  {(
                    (webglAnalysisMetrics.failPixelCount / webglAnalysisMetrics.totalPixelCount) *
                    100
                  ).toFixed(1)}
                  %)
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* WEBGL-002: Scale Bar */}
      {webglComparisonSettings.showScaleBar && (
        <div
          className={`absolute ${
            webglComparisonSettings.scaleBarPosition === 'top'
              ? 'top-16 left-1/2 -translate-x-1/2'
              : webglComparisonSettings.scaleBarPosition === 'bottom'
                ? 'bottom-16 left-1/2 -translate-x-1/2'
                : webglComparisonSettings.scaleBarPosition === 'left'
                  ? 'left-4 top-1/2 -translate-y-1/2'
                  : 'right-4 top-1/2 -translate-y-1/2'
          } surface-control-elevation ui-radius-md border border-border/40 bg-surface-alt/85 p-2 backdrop-blur-sm`}
        >
          {webglComparisonSettings.scaleBarPosition === 'top' ||
          webglComparisonSettings.scaleBarPosition === 'bottom' ? (
            <div className="flex flex-col items-center">
              <div
                className="ui-radius-sm h-4 w-48"
                style={{
                  background: 'linear-gradient(to right, #000000, #ff0000, #ffff00, #ffffff)',
                }}
              />
              <div className="flex justify-between w-48 text-xs text-muted-foreground mt-1">
                <span>0</span>
                <span>Low</span>
                <span>Mid</span>
                <span>High</span>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <div
                className="ui-radius-sm h-48 w-4"
                style={{
                  background: 'linear-gradient(to top, #000000, #ff0000, #ffff00, #ffffff)',
                }}
              />
              <div className="flex flex-col justify-between h-48 text-xs text-muted-foreground">
                <span>High</span>
                <span>Mid</span>
                <span>Low</span>
                <span>0</span>
              </div>
            </div>
          )}
        </div>
      )}

      {/* WEBGL-007: Zoom indicator */}
      {webglComparisonSettings.webglZoom > 1 && (
        <div className="surface-control-elevation ui-radius-sm absolute top-14 left-4 border border-border/40 bg-surface-alt/85 px-2 py-1 text-xs text-muted-foreground backdrop-blur-sm">
          Zoom: {webglComparisonSettings.webglZoom.toFixed(1)}x • Double-click to reset
        </div>
      )}

      {/* WEBGL-003: Cursor Value Inspector */}
      {webglComparisonSettings.showCursorInspector && cursorPixelInfo.a && cursorPixelInfo.b && (
        <div
          className="surface-control-elevation ui-radius-md pointer-events-none absolute z-50 border border-border/40 bg-surface-alt/90 px-3 py-2 text-xs font-mono backdrop-blur-sm"
          style={{
            left: screenMousePos.x,
            top: screenMousePos.y,
          }}
        >
          <div className="mb-1 font-semibold text-foreground">Pixel Inspector</div>
          <div className="grid grid-cols-2 gap-x-4 gap-y-0.5">
            <div className="text-muted-foreground">Source A:</div>
            <div className="flex items-center gap-1">
              <span style={{ color: `rgb(${cursorPixelInfo.a.r}, 100, 100)` }}>
                {cursorPixelInfo.a.r}
              </span>
              <span style={{ color: `rgb(100, ${cursorPixelInfo.a.g}, 100)` }}>
                {cursorPixelInfo.a.g}
              </span>
              <span style={{ color: `rgb(100, 100, ${cursorPixelInfo.a.b})` }}>
                {cursorPixelInfo.a.b}
              </span>
              <span
                className="ui-radius-sm ml-1 h-3 w-3"
                style={{
                  backgroundColor: `rgb(${cursorPixelInfo.a.r}, ${cursorPixelInfo.a.g}, ${cursorPixelInfo.a.b})`,
                }}
              />
            </div>
            <div className="text-muted-foreground">Source B:</div>
            <div className="flex items-center gap-1">
              <span style={{ color: `rgb(${cursorPixelInfo.b.r}, 100, 100)` }}>
                {cursorPixelInfo.b.r}
              </span>
              <span style={{ color: `rgb(100, ${cursorPixelInfo.b.g}, 100)` }}>
                {cursorPixelInfo.b.g}
              </span>
              <span style={{ color: `rgb(100, 100, ${cursorPixelInfo.b.b})` }}>
                {cursorPixelInfo.b.b}
              </span>
              <span
                className="ui-radius-sm ml-1 h-3 w-3"
                style={{
                  backgroundColor: `rgb(${cursorPixelInfo.b.r}, ${cursorPixelInfo.b.g}, ${cursorPixelInfo.b.b})`,
                }}
              />
            </div>
            <div className="text-muted-foreground">Diff:</div>
            <div className="text-primary">
              {Math.abs(cursorPixelInfo.a.r - cursorPixelInfo.b.r)}{' '}
              {Math.abs(cursorPixelInfo.a.g - cursorPixelInfo.b.g)}{' '}
              {Math.abs(cursorPixelInfo.a.b - cursorPixelInfo.b.b)}
            </div>
          </div>
        </div>
      )}

      {/* WEBGL-004: ROI Overlay */}
      {(webglComparisonSettings.roi || tempROI) && (
        <div
          className="pointer-events-none absolute border-2 border-primary"
          style={{
            left: `${(tempROI || webglComparisonSettings.roi)!.x * 100}%`,
            top: `${(tempROI || webglComparisonSettings.roi)!.y * 100}%`,
            width: `${(tempROI || webglComparisonSettings.roi)!.width * 100}%`,
            height: `${(tempROI || webglComparisonSettings.roi)!.height * 100}%`,
            boxShadow: '0 0 0 9999px rgba(0,0,0,0.5)',
          }}
        >
          {/* ROI corner handles */}
          <div className="absolute -top-1 -left-1 w-3 h-3 ui-radius-sm bg-primary" />
          <div className="absolute -top-1 -right-1 w-3 h-3 ui-radius-sm bg-primary" />
          <div className="absolute -bottom-1 -left-1 w-3 h-3 ui-radius-sm bg-primary" />
          <div className="absolute -bottom-1 -right-1 w-3 h-3 ui-radius-sm bg-primary" />
          {/* ROI label */}
          {!tempROI && (
            <div className="ui-radius-sm absolute -top-6 left-0 whitespace-nowrap bg-primary px-2 py-0.5 text-xs text-primary-foreground">
              ROI: {(webglComparisonSettings.roi!.width * 100).toFixed(0)}% ×{' '}
              {(webglComparisonSettings.roi!.height * 100).toFixed(0)}%
            </div>
          )}
        </div>
      )}

      {/* WEBGL-004: ROI Drawing Mode Indicator */}
      {webglComparisonSettings.showROIControls && !webglComparisonSettings.roi && !tempROI && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
          <div className="surface-control-elevation ui-radius-md border border-border/40 bg-surface-alt/85 px-4 py-2 text-sm text-foreground backdrop-blur-sm">
            Click and drag to select a region of interest
          </div>
        </div>
      )}

      {/* Control buttons */}
      <ElevatedSurface
        offset={1}
        className="absolute top-4 right-4 ui-radius-lg flex gap-1 border border-transparent p-1"
        style={{ right: webglComparisonSettings.showMetricsOverlay ? '220px' : '16px' }}
      >
        {/* WEBGL-001: Toggle Metrics */}
        <button
          onClick={toggleWebGLMetricsOverlay}
          className={`surface-control-elevation ui-radius-md border p-2 transition-colors ${
            webglComparisonSettings.showMetricsOverlay
              ? 'border-accent bg-accent text-primary-foreground'
              : 'surface-control text-text-secondary hover:text-text-primary'
          }`}
          title="Toggle Metrics Overlay (WEBGL-001)"
        >
          <BarChart3 size={16} />
        </button>

        {/* WEBGL-002: Toggle Scale Bar */}
        <button
          onClick={toggleWebGLScaleBar}
          className={`surface-control-elevation ui-radius-md border p-2 transition-colors ${
            webglComparisonSettings.showScaleBar
              ? 'border-accent bg-accent text-primary-foreground'
              : 'surface-control text-text-secondary hover:text-text-primary'
          }`}
          title="Toggle Scale Bar (WEBGL-002)"
        >
          <Ruler size={16} />
        </button>

        {/* WEBGL-003: Toggle Cursor Inspector */}
        <button
          onClick={toggleWebGLCursorInspector}
          className={`surface-control-elevation ui-radius-md border p-2 transition-colors ${
            webglComparisonSettings.showCursorInspector
              ? 'border-accent bg-accent text-primary-foreground'
              : 'surface-control text-text-secondary hover:text-text-primary'
          }`}
          title="Toggle Cursor Inspector (WEBGL-003)"
        >
          <Crosshair size={16} />
        </button>

        {/* WEBGL-004: ROI Selection */}
        <button
          onClick={toggleROIControls}
          className={`surface-control-elevation ui-radius-md border p-2 transition-colors ${
            webglComparisonSettings.showROIControls
              ? 'border-accent bg-accent text-primary-foreground'
              : 'surface-control text-text-secondary hover:text-text-primary'
          }`}
          title="Draw ROI Selection (WEBGL-004)"
        >
          <Scan size={16} />
        </button>
        {webglComparisonSettings.roi && (
          <button
            onClick={clearROI}
            className="surface-control ui-radius-md border p-2 text-destructive hover:text-destructive/80 transition-colors"
            title="Clear ROI Selection"
          >
            <X size={16} />
          </button>
        )}

        {/* WEBGL-008: Flip A/B */}
        <button
          onClick={toggleWebGLFlipAB}
          className={`surface-control-elevation ui-radius-md border p-2 transition-colors ${
            webglComparisonSettings.flipAB
              ? 'border-accent bg-accent text-primary-foreground'
              : 'surface-control text-text-secondary hover:text-text-primary'
          }`}
          title="Flip A/B Sources (F)"
        >
          <FlipHorizontal size={16} />
        </button>

        {/* WEBGL-007: Zoom controls */}
        <button
          onClick={() => setWebGLZoom(webglComparisonSettings.webglZoom + 1)}
          className="surface-control ui-radius-md border p-2 text-text-secondary hover:text-text-primary transition-colors"
          title="Zoom In"
        >
          <ZoomIn size={16} />
        </button>
        <button
          onClick={() => setWebGLZoom(webglComparisonSettings.webglZoom - 1)}
          className="surface-control ui-radius-md border p-2 text-text-secondary hover:text-text-primary transition-colors"
          disabled={webglComparisonSettings.webglZoom <= 1}
          title="Zoom Out"
        >
          <ZoomOut size={16} />
        </button>
        <button
          onClick={resetWebGLZoom}
          className="surface-control ui-radius-md border p-2 text-text-secondary hover:text-text-primary transition-colors"
          title="Reset Zoom"
        >
          <RotateCcw size={16} />
        </button>

        {/* Separator */}
        <div className="w-px h-6 bg-border mx-1" />

        {/* WEBGL-005: Screenshot Export */}
        <button
          onClick={() => exportScreenshot(false)}
          className="surface-control ui-radius-md border p-2 text-text-secondary hover:text-text-primary transition-colors"
          title="Save Screenshot (PNG)"
        >
          <Camera size={16} />
        </button>
        <button
          onClick={() => exportScreenshot(true)}
          className="surface-control ui-radius-md border p-2 text-text-secondary hover:text-text-primary transition-colors"
          title="Copy to Clipboard"
        >
          <Copy size={16} />
        </button>

        {/* WEBGL-010: PDF Analysis Report */}
        <button
          onClick={exportPDFReport}
          className="surface-control ui-radius-md border p-2 text-text-secondary hover:text-text-primary transition-colors"
          title="Export PDF Analysis Report (WEBGL-010)"
        >
          <FileText size={16} />
        </button>

        {/* WEBGL-011: Split View Toggle */}
        <SplitViewToggle
          onClick={() => setShowSplitView(!showSplitView)}
          isActive={showSplitView}
        />

        {/* WEBGL-015: Presets Toggle */}
        <PresetsToggle
          onClick={() => setShowPresetsPanel(!showPresetsPanel)}
          isActive={showPresetsPanel}
        />

        {/* WEBGL-013: Batch Comparison Toggle */}
        <BatchComparisonToggle onClick={() => setShowBatchComparison(true)} />

        {/* WEBGL-014: Custom Shader Editor Toggle */}
        <ShaderEditorToggle onClick={() => setShowShaderEditor(true)} />

        {/* WEBGL-009: Temporal Diff Graph Toggle (only for videos) */}
        {(mediaA?.type === 'video' || mediaB?.type === 'video') && (
          <>
            <div className="w-px h-6 bg-border mx-1" />
            <button
              onClick={() => setShowTemporalGraph(!showTemporalGraph)}
              className={`surface-control-elevation ui-radius-md border p-2 transition-colors ${
                showTemporalGraph
                  ? 'border-accent bg-accent text-primary-foreground'
                  : 'surface-control text-text-secondary hover:text-text-primary'
              }`}
              title="Temporal Difference Graph (WEBGL-009)"
            >
              <LineChart size={16} />
            </button>
          </>
        )}

        {/* Separator for Scopes */}
        <div className="w-px h-6 bg-border mx-1" />

        {/* SCOPE-008: Histogram Panel Toggle */}
        <button
          onClick={() => setShowHistogramPanel(!showHistogramPanel)}
          className={`surface-control-elevation ui-radius-md border p-2 transition-colors ${
            showHistogramPanel
              ? 'border-accent bg-accent text-primary-foreground'
              : 'surface-control text-text-secondary hover:text-text-primary'
          }`}
          title="Histogram Panel (SCOPE-008)"
        >
          <Activity size={16} />
        </button>

        {/* SCOPE-009: Color Wheel Panel Toggle */}
        <button
          onClick={() => setShowColorWheelPanel(!showColorWheelPanel)}
          className={`surface-control-elevation ui-radius-md border p-2 transition-colors ${
            showColorWheelPanel
              ? 'border-accent bg-accent text-primary-foreground'
              : 'surface-control text-text-secondary hover:text-text-primary'
          }`}
          title="Color Wheel Distribution (SCOPE-009)"
        >
          <Palette size={16} />
        </button>

        {/* SCOPE-010: Gamut Warning Toggle */}
        <button
          onClick={() => setShowGamutWarning(!showGamutWarning)}
          className={`surface-control-elevation ui-radius-md border p-2 transition-colors ${
            showGamutWarning
              ? 'border-accent bg-accent text-primary-foreground'
              : 'surface-control text-text-secondary hover:text-text-primary'
          }`}
          title="Gamut Warning Overlay (SCOPE-010, G)"
        >
          <AlertTriangle size={16} />
        </button>
      </ElevatedSurface>

      {/* Settings indicator */}
      <div className="surface-control-elevation ui-radius-md absolute bottom-4 left-4 border border-border/40 bg-surface-alt/85 px-3 py-1.5 text-xs text-muted-foreground backdrop-blur-sm">
        Amp: {webglComparisonSettings.amplification}x | Threshold:{' '}
        {(webglComparisonSettings.threshold * 100).toFixed(0)}% | Opacity:{' '}
        {(webglComparisonSettings.opacity * 100).toFixed(0)}%
      </div>

      {/* Help text for interactive modes */}
      {webglComparisonSettings.mode === 'pro-loupe' && (
        <div className="surface-control-elevation ui-radius-md absolute bottom-4 right-4 border border-border/40 bg-surface-alt/85 px-3 py-1.5 text-xs text-muted-foreground backdrop-blur-sm">
          Move cursor to inspect • Left = A, Right = B
        </div>
      )}

      {/* WEBGL-009: Temporal Difference Graph */}
      <TemporalDiffGraph
        isVisible={showTemporalGraph && (mediaA?.type === 'video' || mediaB?.type === 'video')}
      />

      {/* WEBGL-011: Split View */}
      <WebGLSplitView isVisible={showSplitView} onToggle={() => setShowSplitView(false)} />

      {/* WEBGL-015: Presets Panel */}
      <WebGLPresetsPanel isOpen={showPresetsPanel} onClose={() => setShowPresetsPanel(false)} />

      {/* WEBGL-013: Batch Comparison */}
      <BatchComparison isOpen={showBatchComparison} onClose={() => setShowBatchComparison(false)} />

      {/* WEBGL-014: Custom Shader Editor */}
      <CustomShaderEditor
        isOpen={showShaderEditor}
        onClose={() => setShowShaderEditor(false)}
        onApplyShader={(fragmentShader) => {
          // Apply custom shader to renderer
          if (rendererRef.current) {
            // Store the custom shader for use
            console.log('Custom shader applied:', fragmentShader.substring(0, 100) + '...')
          }
        }}
      />

      {/* SCOPE-008: Histogram Panel */}
      <HistogramPanel
        videoARef={videoARef}
        videoBRef={videoBRef}
        imageARef={imgARef}
        imageBRef={imgBRef}
        isVisible={showHistogramPanel}
        onClose={() => setShowHistogramPanel(false)}
      />

      {/* SCOPE-009: Color Wheel Panel */}
      <ColorWheelPanel
        videoARef={videoARef}
        videoBRef={videoBRef}
        imageARef={imgARef}
        imageBRef={imgBRef}
        isVisible={showColorWheelPanel}
        onClose={() => setShowColorWheelPanel(false)}
      />

      {/* SCOPE-010: Gamut Warning Overlay */}
      <GamutWarningOverlay
        videoARef={videoARef}
        videoBRef={videoBRef}
        imageARef={imgARef}
        imageBRef={imgBRef}
        isVisible={showGamutWarning}
        onClose={() => setShowGamutWarning(false)}
      />
    </div>
  )
}

function updateInputTexture(
  renderer: WebGLComparisonRenderer,
  uploaded: Partial<Record<'A' | 'B', UploadedFrame>>,
  side: 'A' | 'B',
  source: VisualFrameElement | null,
  playing: boolean,
): void {
  if (!source) return

  let revision: string | undefined
  if (source instanceof HTMLImageElement) {
    if (!source.complete || !source.naturalWidth) return
    revision = source.currentSrc
  } else if (source instanceof HTMLVideoElement) {
    if (source.seeking || source.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return
    // 非表示の動画要素では、フレーム通知の頻度を再生中の更新判定に使わない。
    if (!playing) {
      revision = `${source.currentSrc}:${source.currentTime}`
    }
  } else {
    if (!isVideoFrameReady(source)) return
    const { frameMediaId, frameClipId, framePresentedGeneration, frameMediaTime } = source.dataset
    if (frameMediaTime !== undefined) {
      revision = `${frameMediaId}:${frameClipId}:${framePresentedGeneration}:${frameMediaTime}`
    }
  }

  const previous = uploaded[side]
  if (revision !== undefined && previous?.source === source && previous.revision === revision)
    return
  renderer.updateTexture(side, source)
  uploaded[side] = revision === undefined ? undefined : { source, revision }
}
