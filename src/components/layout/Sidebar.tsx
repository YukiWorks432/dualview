import {
  FolderOpen,
  Settings,
  Sliders,
  ChevronRight,
  ChevronLeft,
  Eye,
  EyeOff,
  X,
  Microscope,
  Save,
  ExternalLink,
} from 'lucide-react'
import { useState, useEffect } from 'react'

import { countPlaybackRender } from '../../lib/playbackRenderDiagnostic'
import {
  getAllComparisonCategories,
  getComparisonModeInfo,
} from '../../lib/webgl/comparison-shaders'
import { usePersistenceStore } from '../../stores/persistenceStore'
import { useProjectStore } from '../../stores/projectStore'
import { useTimelineStore } from '../../stores/timelineStore'
import type { BlendMode, SplitLayout, ExportSettings, WebGLComparisonMode } from '../../types'
import { DifferenceHighlightSettings } from '../comparison/DifferenceHighlightSettings'
import { MediaLibrary } from '../media/MediaLibrary'
import { MediaUpload } from '../media/MediaUpload'
import { AspectRatioSelector, ButtonWithIcon, ElevatedSurface, Select, Slider } from '../ui'

type Tab = 'media' | 'settings'

interface SidebarProps {
  onCollapse?: () => void
  isMobileOpen?: boolean
  onMobileClose?: () => void
  onOpenProjects?: () => void
}

export function Sidebar({ onCollapse, isMobileOpen, onMobileClose, onOpenProjects }: SidebarProps) {
  if (import.meta.env.VITE_PLAYBACK_RENDER_DIAGNOSTIC === '1') countPlaybackRender('Sidebar')
  const [activeTab, setActiveTab] = useState<Tab>('media')
  const { saveCurrentProject, saveStatus, projectMetadata } = usePersistenceStore()
  const {
    comparisonMode,
    blendMode,
    setBlendMode,
    splitLayout,
    setSplitLayout,
    sliderPosition,
    setSliderPosition,
    sliderOrientation,
    setSliderOrientation,
    hideSlider,
    toggleHideSlider,
    exportSettings,
    setExportSettings,
    webglComparisonSettings,
    setWebGLComparisonMode,
    setWebGLComparisonSettings,
  } = useProjectStore()

  // Prevent body scroll when mobile sidebar is open
  useEffect(() => {
    if (isMobileOpen) {
      document.body.classList.add('body-no-scroll')
    } else {
      document.body.classList.remove('body-no-scroll')
    }
    return () => document.body.classList.remove('body-no-scroll')
  }, [isMobileOpen])

  // Desktop sidebar
  const sidebarContent = (
    <aside
      className={`
      surface-wash border-r border-border flex flex-col
      ${isMobileOpen ? 'mobile-drawer animate-slide-in-left' : 'w-72 hide-mobile'}
    `}
    >
      {/* Project controls - at top of sidebar */}
      <ElevatedSurface
        offset={1}
        className="flex items-center justify-between border-b border-border px-3 py-2 shrink-0"
      >
        <div className="flex items-center gap-1">
          <ButtonWithIcon
            variant="secondary"
            size="sm"
            title="Open Projects"
            onClick={onOpenProjects}
            className="h-7 px-2 gap-1.5 text-xs"
            icon={<FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />}
          >
            <span className="hidden sm:inline">Projects</span>
          </ButtonWithIcon>
          <ButtonWithIcon
            variant="secondary"
            size="sm"
            title="Save Project (Ctrl+S)"
            onClick={() => saveCurrentProject()}
            disabled={saveStatus === 'saving' || !projectMetadata}
            className={`h-7 px-2 gap-1.5 text-xs ${saveStatus === 'saving' ? 'animate-pulse' : ''}`}
            icon={<Save className="w-3.5 h-3.5" aria-hidden="true" />}
          >
            <span className="hidden sm:inline">Save</span>
          </ButtonWithIcon>
        </div>
        {saveStatus === 'saved' && (
          <span className="text-[10px] text-muted-foreground">Saved locally</span>
        )}
        {saveStatus === 'saving' && (
          <span className="text-[10px] text-primary">Saving locally...</span>
        )}
        {saveStatus === 'unsaved' && (
          <span className="text-[10px] text-muted-foreground">Unsaved changes</span>
        )}
        {saveStatus === 'error' && (
          <span className="text-[10px] text-destructive">Save failed</span>
        )}
      </ElevatedSurface>

      {/* Tab navigation - Jakob's Law: Familiar tab pattern */}
      <div className="flex border-b border-border shrink-0">
        {/* Mobile close button */}
        {isMobileOpen && onMobileClose && (
          <button
            onClick={onMobileClose}
            className="surface-control ui-radius-md inline-flex items-center justify-center border px-3 py-3 text-muted-foreground hover:text-foreground transition-all"
            title="Close Sidebar"
          >
            <X className="w-5 h-5" />
          </button>
        )}
        <button
          className={`surface-control flex-1 border py-3 text-sm font-medium transition-all duration-150 relative ${
            activeTab === 'media'
              ? 'surface-active text-foreground'
              : 'text-muted-foreground hover:text-foreground'
          }`}
          onClick={() => setActiveTab('media')}
        >
          <FolderOpen
            className={`w-4 h-4 inline-block mr-2 transition-transform ${activeTab === 'media' ? 'scale-110' : ''}`}
          />
          Media
          {/* Active indicator - Von Restorff Effect */}
          {activeTab === 'media' && (
            <span className="absolute bottom-0 left-2 right-2 h-0.5 bg-primary" />
          )}
        </button>
        <button
          className={`surface-control flex-1 border py-3 text-sm font-medium transition-all duration-150 relative ${
            activeTab === 'settings'
              ? 'surface-active text-foreground'
              : 'text-muted-foreground hover:text-foreground'
          }`}
          onClick={() => setActiveTab('settings')}
        >
          <Settings
            className={`w-4 h-4 inline-block mr-2 transition-transform ${activeTab === 'settings' ? 'scale-110' : ''}`}
          />
          Settings
          {activeTab === 'settings' && (
            <span className="absolute bottom-0 left-2 right-2 h-0.5 bg-primary" />
          )}
        </button>
        {onCollapse && !isMobileOpen && (
          <button
            onClick={onCollapse}
            className="surface-control ui-radius-md inline-flex items-center justify-center border px-2 text-muted-foreground hover:text-foreground transition-all duration-150 group hide-mobile"
            title={comparisonMode === 'audio' ? 'Collapse Sidebar' : 'Collapse Sidebar (B)'}
          >
            <ChevronLeft className="w-4 h-4 group-hover:-translate-x-0.5 transition-transform" />
          </button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-4">
        {activeTab === 'media' && <MediaPanel />}
        {activeTab === 'settings' && (
          <SettingsPanel
            comparisonMode={comparisonMode}
            blendMode={blendMode}
            setBlendMode={setBlendMode}
            splitLayout={splitLayout}
            setSplitLayout={setSplitLayout}
            sliderPosition={sliderPosition}
            setSliderPosition={setSliderPosition}
            sliderOrientation={sliderOrientation}
            setSliderOrientation={setSliderOrientation}
            hideSlider={hideSlider}
            toggleHideSlider={toggleHideSlider}
            exportSettings={exportSettings}
            setExportSettings={setExportSettings}
            webglComparisonSettings={webglComparisonSettings}
            setWebGLComparisonMode={setWebGLComparisonMode}
            setWebGLComparisonSettings={setWebGLComparisonSettings}
          />
        )}
      </div>

      {/* Project lineage links */}
      <div className="surface-control shrink-0 p-3 border-t border-border/50 safe-area-bottom text-[10px]">
        <div className="space-y-2">
          <div>
            <div className="text-muted-foreground mb-1">Site information</div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {[
                ['Privacy', '/privacy/'],
                ['Terms', '/terms/'],
                ['About', '/about/'],
                ['Licenses', '/licenses/'],
              ].map(([label, href]) => (
                <a
                  key={href}
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`${label} (opens in a new tab)`}
                  className="inline-flex items-center gap-0.5 text-muted-foreground transition-colors hover:text-foreground"
                >
                  {label}
                  <ExternalLink className="h-2.5 w-2.5" aria-hidden="true" />
                </a>
              ))}
            </div>
          </div>
          <div className="pt-2 border-t border-border/30">
            <div className="text-muted-foreground mb-1">Maintained fork</div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <a
                href="https://github.com/YukiWorks432/dualview"
                target="_blank"
                rel="noopener noreferrer"
                className="text-muted-foreground hover:text-foreground transition-colors"
              >
                GitHub
              </a>
              <a
                href="https://x.com/YuK1_Works"
                target="_blank"
                rel="noopener noreferrer"
                className="text-muted-foreground hover:text-foreground transition-colors"
              >
                @YuK1_Works
              </a>
              <a
                href="https://hanayuki.xyz"
                target="_blank"
                rel="noopener noreferrer"
                className="text-muted-foreground hover:text-foreground transition-colors"
              >
                hanayuki.xyz
              </a>
            </div>
          </div>
          <div className="pt-2 border-t border-border/30">
            <div className="text-muted-foreground mb-1">Original project</div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <a
                href="https://github.com/gokayfem/dualview"
                target="_blank"
                rel="noopener noreferrer"
                className="text-muted-foreground hover:text-foreground transition-colors"
              >
                GitHub
              </a>
              <a
                href="https://dualview.ai"
                target="_blank"
                rel="noopener noreferrer"
                className="text-muted-foreground hover:text-foreground transition-colors"
              >
                dualview.ai
              </a>
              <a
                href="https://huggingface.co/gokaygokay"
                target="_blank"
                rel="noopener noreferrer"
                className="text-muted-foreground hover:text-foreground transition-colors"
              >
                Hugging Face
              </a>
            </div>
          </div>
        </div>
      </div>
    </aside>
  )

  // Mobile: render with overlay backdrop
  if (isMobileOpen) {
    return (
      <>
        <div className="mobile-drawer-overlay" onClick={onMobileClose} />
        {sidebarContent}
      </>
    )
  }

  // Desktop: render normally
  return sidebarContent
}

function MediaPanel() {
  if (import.meta.env.VITE_PLAYBACK_RENDER_DIAGNOSTIC === '1') countPlaybackRender('MediaPanel')
  const { tracks } = useTimelineStore()

  // Zeigarnik Effect - Show comparison readiness
  const trackA = tracks.find((t: { type: string }) => t.type === 'a')
  const trackB = tracks.find((t: { type: string }) => t.type === 'b')
  const hasMediaA = trackA && trackA.clips?.length > 0
  const hasMediaB = trackB && trackB.clips?.length > 0
  const completionSteps = [hasMediaA, hasMediaB].filter(Boolean).length
  const isReady = completionSteps === 2

  return (
    <div className="space-y-4">
      {/* Comparison readiness indicator - Zeigarnik Effect + Goal-Gradient Effect */}
      <ElevatedSurface
        offset={1}
        className={`ui-radius-lg border p-3 transition-[border-color,box-shadow] duration-200 ${
          isReady ? 'border-primary/60' : 'border-border'
        }`}
      >
        <div className="flex items-center justify-between mb-2">
          <span className="text-xs font-medium text-muted-foreground">
            {isReady ? '✓ Ready to Compare' : 'Setup Progress'}
          </span>
          <span
            className={`text-xs font-mono ${isReady ? 'text-primary' : 'text-muted-foreground'}`}
          >
            {completionSteps}/2
          </span>
        </div>
        {/* Progress bar with animation */}
        <div className="flex gap-1 mb-2">
          <div
            className={`ui-radius-sm flex-1 h-1.5 transition-all duration-300 ${
              hasMediaA ? 'bg-compare-a' : 'bg-border animate-pulse-subtle'
            }`}
          />
          <div
            className={`ui-radius-sm flex-1 h-1.5 transition-all duration-300 ${
              hasMediaB ? 'bg-compare-b' : 'bg-border animate-pulse-subtle'
            }`}
          />
        </div>
        <div className="flex justify-between text-[10px]">
          <span
            className={`flex items-center gap-1 ${hasMediaA ? 'text-compare-a' : 'text-muted-foreground'}`}
          >
            {hasMediaA ? '● Media A' : '○ Add Media A'}
          </span>
          <span
            className={`flex items-center gap-1 ${hasMediaB ? 'text-compare-b' : 'text-muted-foreground'}`}
          >
            {hasMediaB ? '● Media B' : '○ Add Media B'}
          </span>
        </div>
        {/* Helpful hint - Paradox of Active User */}
        {!isReady && (
          <p className="text-[10px] text-muted-foreground mt-2 pt-2 border-t border-border/50">
            💡 Drag files or paste URLs to add media
          </p>
        )}
      </ElevatedSurface>

      <MediaUpload />

      <div className="space-y-2">
        <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider flex items-center justify-between">
          Library
          <kbd className="kbd text-[9px]">B</kbd>
        </h3>
        <MediaLibrary />
      </div>
    </div>
  )
}

interface SettingsPanelProps {
  comparisonMode: string
  blendMode: BlendMode
  setBlendMode: (mode: BlendMode) => void
  splitLayout: SplitLayout
  setSplitLayout: (layout: SplitLayout) => void
  sliderPosition: number
  setSliderPosition: (position: number) => void
  sliderOrientation: 'vertical' | 'horizontal'
  setSliderOrientation: (orientation: 'vertical' | 'horizontal') => void
  hideSlider: boolean
  toggleHideSlider: () => void
  exportSettings: ExportSettings
  setExportSettings: (settings: Partial<ExportSettings>) => void
  webglComparisonSettings: {
    mode: WebGLComparisonMode
    amplification: number
    threshold: number
    blockSize: number
    opacity: number
    loupeSize: number
    loupeZoom: number
    checkerSize: number
  }
  setWebGLComparisonMode: (mode: WebGLComparisonMode) => void
  setWebGLComparisonSettings: (
    settings: Partial<{
      amplification: number
      threshold: number
      blockSize: number
      opacity: number
      loupeSize: number
      loupeZoom: number
      checkerSize: number
    }>,
  ) => void
}

function SettingsPanel({
  comparisonMode,
  blendMode,
  setBlendMode,
  splitLayout,
  setSplitLayout,
  sliderPosition,
  setSliderPosition,
  sliderOrientation,
  setSliderOrientation,
  hideSlider,
  toggleHideSlider,
  exportSettings,
  setExportSettings,
  webglComparisonSettings,
  setWebGLComparisonMode,
  setWebGLComparisonSettings,
}: SettingsPanelProps) {
  // Mode-specific hints - Postel's Law: Help users understand
  const modeHints: Record<string, string> = {
    slider: 'Drag the slider or press H to hide it',
    blend: 'Difference mode highlights changes between A and B',
    split: '2x2 shows all corners for detailed comparison',
    'side-by-side': 'Perfect for comparing two versions simultaneously',
    flicker: 'Rapidly switches between A and B to spot differences',
    heatmap: 'Shows pixel-level differences as a heat map',
    'prompt-diff': 'Highlights text changes between prompts',
    'json-diff': 'Compares JSON structures with syntax highlighting',
    audio: 'Visualizes audio waveforms for comparison',
  }

  return (
    <div className="space-y-4">
      {/* Current mode indicator - helps with context */}
      <ElevatedSurface offset={1} className="ui-radius-lg border border-primary/30 p-3">
        <div className="text-[10px] uppercase tracking-wider text-primary font-medium mb-1">
          Current Mode
        </div>
        <div className="text-sm font-medium text-foreground capitalize">
          {comparisonMode.replace('-', ' ')}
        </div>
        <p className="text-[10px] text-muted-foreground mt-1">
          {modeHints[comparisonMode] || 'Configure settings below'}
        </p>
      </ElevatedSurface>

      {/* WebGL Difference settings - show at top when in webgl-compare mode */}
      {comparisonMode === 'webgl-compare' && (
        <ElevatedSurface
          offset={1}
          className="ui-radius-lg space-y-4 border border-border p-4 animate-slide-down"
        >
          <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
            <Microscope className="w-4 h-4 text-primary" />
            Difference
          </h3>
          <p className="text-[10px] text-muted-foreground -mt-2">26 advanced comparison modes</p>

          {/* Category selector */}
          <Select
            label="Category"
            value={
              getAllComparisonCategories().find((category) =>
                category.modes.includes(webglComparisonSettings.mode),
              )?.id ?? ''
            }
            onValueChange={(value) => {
              const category = value
              const categories = getAllComparisonCategories()
              const cat = categories.find(
                (c) => c.id === category || c.modes[0]?.startsWith(category),
              )
              if (cat && cat.modes.length > 0) {
                setWebGLComparisonMode(cat.modes[0])
              }
            }}
            options={getAllComparisonCategories().map((cat) => ({
              value: cat.id,
              label: `${cat.icon} ${cat.label}`,
            }))}
          />

          {/* Mode selector */}
          <Select
            label="Analysis Mode"
            value={webglComparisonSettings.mode}
            onValueChange={(value) => setWebGLComparisonMode(value as WebGLComparisonMode)}
            options={(() => {
              const categories = getAllComparisonCategories()
              const currentCategory = webglComparisonSettings.mode.split('-')[0]
              const cat = categories.find(
                (c) =>
                  c.modes.some((m) => m.startsWith(currentCategory)) || c.id === currentCategory,
              )
              return (cat?.modes || []).map((mode) => {
                const info = getComparisonModeInfo(mode)
                return { value: mode, label: info?.label || mode }
              })
            })()}
          />

          {/* Mode description */}
          <p className="text-[10px] text-muted-foreground">
            {getComparisonModeInfo(webglComparisonSettings.mode)?.description || ''}
          </p>

          {/* Amplification slider */}
          <Slider
            label={`Amplification: ${webglComparisonSettings.amplification}x`}
            min={1}
            max={100}
            step={1}
            value={webglComparisonSettings.amplification}
            onChange={(e) => setWebGLComparisonSettings({ amplification: Number(e.target.value) })}
          />

          {/* Threshold slider */}
          <Slider
            label={`Threshold: ${(webglComparisonSettings.threshold * 100).toFixed(0)}%`}
            min={0}
            max={0.5}
            step={0.01}
            value={webglComparisonSettings.threshold}
            onChange={(e) => setWebGLComparisonSettings({ threshold: Number(e.target.value) })}
          />

          {/* Opacity slider */}
          <Slider
            label={`Opacity: ${(webglComparisonSettings.opacity * 100).toFixed(0)}%`}
            min={0}
            max={1}
            step={0.05}
            value={webglComparisonSettings.opacity}
            onChange={(e) => setWebGLComparisonSettings({ opacity: Number(e.target.value) })}
          />

          {/* Block size for struct-block mode */}
          {webglComparisonSettings.mode === 'struct-block' && (
            <Select
              label="Block Size"
              value={String(webglComparisonSettings.blockSize)}
              onValueChange={(value) => setWebGLComparisonSettings({ blockSize: Number(value) })}
              options={[
                { value: '4', label: '4x4' },
                { value: '8', label: '8x8' },
                { value: '16', label: '16x16' },
                { value: '32', label: '32x32' },
              ]}
            />
          )}

          {/* Checker size for pro-checkerboard mode */}
          {webglComparisonSettings.mode === 'pro-checkerboard' && (
            <Slider
              label={`Checker Size: ${webglComparisonSettings.checkerSize}px`}
              min={8}
              max={128}
              step={8}
              value={webglComparisonSettings.checkerSize}
              onChange={(e) => setWebGLComparisonSettings({ checkerSize: Number(e.target.value) })}
            />
          )}

          {/* Loupe settings for pro-loupe mode */}
          {webglComparisonSettings.mode === 'pro-loupe' && (
            <>
              <Slider
                label={`Loupe Size: ${webglComparisonSettings.loupeSize}px`}
                min={100}
                max={400}
                step={20}
                value={webglComparisonSettings.loupeSize}
                onChange={(e) => setWebGLComparisonSettings({ loupeSize: Number(e.target.value) })}
              />
              <Slider
                label={`Zoom: ${webglComparisonSettings.loupeZoom}x`}
                min={2}
                max={8}
                step={1}
                value={webglComparisonSettings.loupeZoom}
                onChange={(e) => setWebGLComparisonSettings({ loupeZoom: Number(e.target.value) })}
              />
            </>
          )}

          {/* ANALYSIS-001: Multi-Scale Edge scale selector */}
          {webglComparisonSettings.mode === 'analysis-multiscale-edge' && (
            <Select
              label="Scale"
              value={String(webglComparisonSettings.blockSize)}
              onValueChange={(value) => setWebGLComparisonSettings({ blockSize: Number(value) })}
              options={[
                { value: '1', label: 'Fine (1px) - Texture detail, noise' },
                { value: '4', label: 'Medium (4px) - Object edges' },
                { value: '16', label: 'Coarse (16px) - Large structures' },
                { value: '32', label: 'Combined - All scales (RGB)' },
              ]}
            />
          )}

          {/* ANALYSIS-002: Local Contrast Map radius slider */}
          {webglComparisonSettings.mode === 'analysis-local-contrast' && (
            <Select
              label="Analysis Radius"
              value={String(webglComparisonSettings.blockSize)}
              onValueChange={(value) => setWebGLComparisonSettings({ blockSize: Number(value) })}
              options={[
                { value: '4', label: '4px - Fine detail' },
                { value: '8', label: '8px - Standard' },
                { value: '16', label: '16px - Medium structures' },
                { value: '32', label: '32px - Large areas' },
              ]}
            />
          )}

          {/* ANALYSIS-003: Gradient Direction view selector */}
          {webglComparisonSettings.mode === 'analysis-gradient-direction' && (
            <Select
              label="View Mode"
              value={String(webglComparisonSettings.blockSize)}
              onValueChange={(value) => setWebGLComparisonSettings({ blockSize: Number(value) })}
              options={[
                { value: '4', label: 'Source A direction' },
                { value: '8', label: 'Source B direction' },
                { value: '16', label: 'Direction difference' },
                { value: '32', label: 'Split comparison (interactive)' },
              ]}
            />
          )}

          {/* SCOPE-004: False Color preset selector */}
          {(webglComparisonSettings.mode === 'exposure-false-color' ||
            webglComparisonSettings.mode === 'exposure-false-color-compare') && (
            <Select
              label="Preset"
              value={
                webglComparisonSettings.amplification < 34
                  ? 'broadcast'
                  : webglComparisonSettings.amplification < 67
                    ? 'cinematic'
                    : 'custom'
              }
              onValueChange={(value) => {
                const preset = value
                if (preset === 'broadcast') setWebGLComparisonSettings({ amplification: 1 })
                else if (preset === 'cinematic') setWebGLComparisonSettings({ amplification: 50 })
                else setWebGLComparisonSettings({ amplification: 80 })
              }}
              options={[
                { value: 'broadcast', label: 'Broadcast Safe (IRE standard)' },
                { value: 'cinematic', label: 'Cinematic (wider range)' },
                { value: 'custom', label: 'Custom (use threshold)' },
              ]}
            />
          )}

          {/* SCOPE-005: Focus Peaking color selector */}
          {(webglComparisonSettings.mode === 'exposure-focus-peak' ||
            webglComparisonSettings.mode === 'exposure-focus-peak-compare') && (
            <>
              <Select
                label="Peak Color"
                value={
                  webglComparisonSettings.amplification < 21
                    ? 'red'
                    : webglComparisonSettings.amplification < 41
                      ? 'green'
                      : webglComparisonSettings.amplification < 61
                        ? 'blue'
                        : webglComparisonSettings.amplification < 81
                          ? 'yellow'
                          : 'white'
                }
                onValueChange={(value) => {
                  const color = value
                  if (color === 'red') setWebGLComparisonSettings({ amplification: 1 })
                  else if (color === 'green') setWebGLComparisonSettings({ amplification: 30 })
                  else if (color === 'blue') setWebGLComparisonSettings({ amplification: 50 })
                  else if (color === 'yellow') setWebGLComparisonSettings({ amplification: 70 })
                  else setWebGLComparisonSettings({ amplification: 90 })
                }}
                options={[
                  { value: 'red', label: 'Red' },
                  { value: 'green', label: 'Green' },
                  { value: 'blue', label: 'Blue' },
                  { value: 'yellow', label: 'Yellow' },
                  { value: 'white', label: 'White' },
                ]}
              />
              <Slider
                label={`Sensitivity: ${(webglComparisonSettings.threshold * 100).toFixed(0)}%`}
                min={0}
                max={0.5}
                step={0.01}
                value={webglComparisonSettings.threshold}
                onChange={(e) => setWebGLComparisonSettings({ threshold: Number(e.target.value) })}
              />
              <p className="text-[10px] text-muted-foreground">
                Higher = stricter edge detection (fewer peaks)
              </p>
            </>
          )}

          {/* SCOPE-006: Zebra Stripes level selector */}
          {(webglComparisonSettings.mode === 'exposure-zebra' ||
            webglComparisonSettings.mode === 'exposure-zebra-compare') && (
            <>
              <Select
                label="Zebra Level"
                value={
                  webglComparisonSettings.amplification < 34
                    ? '90'
                    : webglComparisonSettings.amplification < 67
                      ? '95'
                      : '100'
                }
                onValueChange={(value) => {
                  const level = value
                  if (level === '90') setWebGLComparisonSettings({ amplification: 1 })
                  else if (level === '95') setWebGLComparisonSettings({ amplification: 50 })
                  else setWebGLComparisonSettings({ amplification: 80 })
                }}
                options={[
                  { value: '90', label: '90% (highlight warning)' },
                  { value: '95', label: '95% (near clip)' },
                  { value: '100', label: '100% (clipped only)' },
                ]}
              />
              <Slider
                label={`Under-exposure: ${(webglComparisonSettings.threshold * 15).toFixed(0)}%`}
                min={0}
                max={0.5}
                step={0.05}
                value={webglComparisonSettings.threshold}
                onChange={(e) => setWebGLComparisonSettings({ threshold: Number(e.target.value) })}
              />
              <p className="text-[10px] text-muted-foreground">
                Show blue zebras for crushed blacks (0 = off)
              </p>
            </>
          )}

          {/* SCOPE-007: Zone System info */}
          {(webglComparisonSettings.mode === 'exposure-zone-system' ||
            webglComparisonSettings.mode === 'exposure-zone-compare') && (
            <div className="surface-control ui-radius-md space-y-1 border p-2 text-[10px] text-muted-foreground">
              <p className="font-medium text-muted-foreground">Ansel Adams Zone System:</p>
              <div className="grid grid-cols-2 gap-x-2">
                <span style={{ color: '#000' }}>Zone 0: Pure black</span>
                <span style={{ color: '#260080' }}>Zone I: Near black</span>
                <span style={{ color: '#0000cc' }}>Zone II: Dark tones</span>
                <span style={{ color: '#004d99' }}>Zone III: Dark shadows</span>
                <span style={{ color: '#008080' }}>Zone IV: Shadows</span>
                <span style={{ color: '#009933' }}>Zone V: Middle gray</span>
                <span style={{ color: '#80b300' }}>Zone VI: Light skin</span>
                <span style={{ color: '#ccb300' }}>Zone VII: Light tones</span>
                <span style={{ color: '#ff8000' }}>Zone VIII: Whites</span>
                <span style={{ color: '#ff3333' }}>Zone IX: Near white</span>
                <span style={{ color: '#ff0080' }}>Zone X: Pure white</span>
              </div>
            </div>
          )}
        </ElevatedSurface>
      )}

      {/* ASPECT-001: Aspect Ratio Presets */}
      <ElevatedSurface offset={1} className="ui-radius-lg border border-border p-4">
        <AspectRatioSelector showCustomInput={true} />
      </ElevatedSurface>

      {(comparisonMode === 'slider' || comparisonMode === 'side-by-side') && (
        <DifferenceHighlightSettings />
      )}

      {/* Mode-specific settings - Law of Common Region */}
      {comparisonMode === 'slider' && (
        <ElevatedSurface
          offset={1}
          className="ui-radius-lg space-y-4 border border-border p-4 animate-slide-down"
        >
          <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
            <Sliders className="w-4 h-4 text-primary" />
            Slider Settings
          </h3>

          {/* Hide/Show Slider toggle */}
          <button
            onClick={toggleHideSlider}
            className={`ui-radius-md flex w-full items-center justify-between border p-3 transition-colors ${
              hideSlider
                ? 'surface-active border-primary text-primary'
                : 'surface-control text-foreground'
            }`}
          >
            <span className="text-sm font-medium">
              {hideSlider ? 'Slider Hidden' : 'Slider Visible'}
            </span>
            {hideSlider ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
          </button>

          <Slider
            label="Position"
            value={sliderPosition}
            min={0}
            max={100}
            onChange={(e) => setSliderPosition(Number(e.target.value))}
          />
          <div className="flex items-center justify-between text-[10px] text-muted-foreground -mt-2">
            <span>A side</span>
            <span>B side</span>
          </div>
          <Select
            label="Orientation"
            value={sliderOrientation}
            onValueChange={(value) => setSliderOrientation(value as 'vertical' | 'horizontal')}
            options={[
              { value: 'vertical', label: 'Vertical (Left/Right)' },
              { value: 'horizontal', label: 'Horizontal (Top/Bottom)' },
            ]}
          />
          <p className="text-[10px] text-muted-foreground">
            Press <kbd className="kbd">H</kbd> to toggle slider visibility
          </p>
        </ElevatedSurface>
      )}

      {comparisonMode === 'blend' && (
        <ElevatedSurface
          offset={1}
          className="ui-radius-lg space-y-4 border border-border p-4 animate-slide-down"
        >
          <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
            <ChevronRight className="w-4 h-4 text-primary" />
            Blend Settings
          </h3>
          <Select
            label="Blend Mode"
            value={blendMode}
            onValueChange={(value) => setBlendMode(value as BlendMode)}
            options={[
              { value: 'difference', label: 'Difference (highlights changes)' },
              { value: 'overlay', label: 'Overlay (enhanced contrast)' },
              { value: 'multiply', label: 'Multiply (darker result)' },
              { value: 'screen', label: 'Screen (lighter result)' },
            ]}
          />
        </ElevatedSurface>
      )}

      {comparisonMode === 'split' && (
        <ElevatedSurface
          offset={1}
          className="ui-radius-lg space-y-4 border border-border p-4 animate-slide-down"
        >
          <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
            <ChevronRight className="w-4 h-4 text-primary" />
            Split Layout
          </h3>
          <Select
            label="Layout"
            value={splitLayout}
            onValueChange={(value) => setSplitLayout(value as SplitLayout)}
            options={[
              { value: '2x1', label: 'Horizontal (A | B)' },
              { value: '1x2', label: 'Vertical (A above B)' },
              { value: '2x2', label: 'Grid (4 corners)' },
            ]}
          />
        </ElevatedSurface>
      )}

      {/* Export settings card - always visible */}
      <ElevatedSurface offset={1} className="ui-radius-lg space-y-4 border border-border p-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-foreground">Quick Export</h3>
          <kbd className="kbd">E</kbd>
        </div>
        <p className="text-[10px] text-muted-foreground -mt-2">
          Basic settings • Press E for full options
        </p>
        <div className="grid grid-cols-2 gap-3">
          <Select
            label="Format"
            value={exportSettings.format}
            onValueChange={(value) =>
              setExportSettings({ format: value as 'mp4' | 'webm' | 'gif' })
            }
            options={[
              { value: 'mp4', label: 'MP4' },
              { value: 'webm', label: 'WebM' },
              { value: 'gif', label: 'GIF' },
            ]}
          />
          <Select
            label="Quality"
            value={exportSettings.quality}
            onValueChange={(value) =>
              setExportSettings({ quality: value as 'low' | 'medium' | 'high' })
            }
            options={[
              { value: 'low', label: 'Low' },
              { value: 'medium', label: 'Medium' },
              { value: 'high', label: 'High' },
            ]}
          />
        </div>
        <Select
          label="Resolution"
          value={exportSettings.resolution}
          onValueChange={(value) =>
            setExportSettings({ resolution: value as '720p' | '1080p' | '4k' })
          }
          options={[
            { value: '720p', label: '720p (HD)' },
            { value: '1080p', label: '1080p (Full HD)' },
            { value: '4k', label: '4K (Ultra HD)' },
          ]}
        />
      </ElevatedSurface>

      {/* Keyboard shortcuts hint */}
      <div className="ui-radius-lg border border-dashed border-border p-3 text-center">
        <p className="text-[10px] text-muted-foreground">
          Press <kbd className="kbd">?</kbd> for all keyboard shortcuts
        </p>
      </div>
    </div>
  )
}
