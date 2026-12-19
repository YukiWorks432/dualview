import { ChevronDown, FileSearch, Equal, ArrowUpDown } from 'lucide-react'
import { useState, useEffect } from 'react'

import { getPrimaryAudioTrackMetadata } from '../../lib/media/audio'
import { countPlaybackRender } from '../../lib/playbackRenderDiagnostic'
import { cn } from '../../lib/utils'
import { useMediaStore } from '../../stores/mediaStore'
import { useTimelineStore } from '../../stores/timelineStore'
import type { MediaFile } from '../../types'
import { ElevatedSurface } from '../ui'

interface ExtendedMetadata {
  name: string
  size: string
  sizeBytes: number
  format: string
  type: string
  lastModified: string
  resolution?: string
  width?: number
  height?: number
  aspectRatio?: string
  duration?: string
  durationSeconds?: number
  bitrate?: string
  frameRate?: string
  sampleRate?: string
  channels?: string
}

function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60)
  const secs = Math.floor(seconds % 60)
  const ms = Math.floor((seconds % 1) * 100)
  return `${mins}:${secs.toString().padStart(2, '0')}.${ms.toString().padStart(2, '0')}`
}

function formatFileSize(bytes: number): string {
  if (bytes === 0) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return `${(bytes / Math.pow(k, i)).toFixed(2)} ${sizes[i]}`
}

function formatBitrate(bytes: number, seconds: number): string {
  if (!seconds || seconds === 0) return '—'
  const bitsPerSecond = (bytes * 8) / seconds
  if (bitsPerSecond >= 1000000) {
    return `${(bitsPerSecond / 1000000).toFixed(2)} Mbps`
  }
  return `${(bitsPerSecond / 1000).toFixed(0)} kbps`
}

function calculateAspectRatio(width: number, height: number): string {
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b))
  const divisor = gcd(width, height)
  const w = width / divisor
  const h = height / divisor
  // Common aspect ratios
  if (Math.abs(w / h - 16 / 9) < 0.01) return '16:9'
  if (Math.abs(w / h - 4 / 3) < 0.01) return '4:3'
  if (Math.abs(w / h - 21 / 9) < 0.01) return '21:9'
  if (Math.abs(w / h - 1) < 0.01) return '1:1'
  if (Math.abs(w / h - 9 / 16) < 0.01) return '9:16'
  return `${w}:${h}`
}

async function extractMetadata(media: MediaFile): Promise<ExtendedMetadata> {
  const base: ExtendedMetadata = {
    name: media.name,
    size: formatFileSize(media.file?.size || 0),
    sizeBytes: media.file?.size || 0,
    format: media.file?.name.split('.').pop()?.toUpperCase() || 'Unknown',
    type: media.type,
    lastModified: media.file ? new Date(media.file.lastModified).toLocaleDateString() : '—',
  }

  if (media.type === 'video' || media.type === 'image') {
    if (media.width && media.height) {
      base.resolution = `${media.width} × ${media.height}`
      base.width = media.width
      base.height = media.height
      base.aspectRatio = calculateAspectRatio(media.width, media.height)
    }
  }

  if (media.type === 'video') {
    if (media.frameRate !== undefined) {
      const rate = Number(media.frameRate.toFixed(3))
      base.frameRate = media.variableFrameRate ? `${rate} fps (variable)` : `${rate} fps`
    }
    if (media.duration) {
      base.duration = formatDuration(media.duration)
      base.durationSeconds = media.duration
      if (media.file?.size) {
        base.bitrate = formatBitrate(media.file.size, media.duration)
      }
    }
  }

  // Try to get more video info from video element
  if (media.type === 'video' && media.url && media.playbackBackend !== 'mediabunny') {
    try {
      const video = document.createElement('video')
      video.src = media.url
      video.preload = 'metadata'
      await new Promise<void>((resolve) => {
        video.onloadedmetadata = () => resolve()
        setTimeout(resolve, 2000) // Timeout fallback
      })
      if (video.videoWidth && video.videoHeight) {
        base.resolution = `${video.videoWidth} × ${video.videoHeight}`
        base.width = video.videoWidth
        base.height = video.videoHeight
        base.aspectRatio = calculateAspectRatio(video.videoWidth, video.videoHeight)
      }
    } catch {
      // Ignore errors
    }
  }

  // Read embedded audio track metadata without decoding the full program.
  if (media.type === 'video' && media.file) {
    try {
      const audioMetadata = await getPrimaryAudioTrackMetadata(media.file)
      if (audioMetadata) {
        base.sampleRate = `${audioMetadata.sampleRate} Hz`
        base.channels =
          audioMetadata.numberOfChannels === 1
            ? 'Mono'
            : audioMetadata.numberOfChannels === 2
              ? 'Stereo'
              : `${audioMetadata.numberOfChannels} channels`
      }
    } catch {
      // Audio metadata is optional.
    }
  }

  return base
}

interface ComparisonRowProps {
  label: string
  valueA?: string | number | null
  valueB?: string | number | null
  unit?: string
}

function ComparisonRow({ label, valueA, valueB, unit }: ComparisonRowProps) {
  const strA = valueA?.toString() || '—'
  const strB = valueB?.toString() || '—'
  const isSame = strA === strB && strA !== '—'
  const isDifferent = strA !== strB && strA !== '—' && strB !== '—'

  return (
    <div className="grid grid-cols-[100px_1fr_24px_1fr] gap-2 items-center py-1.5 border-b border-border/50 last:border-0">
      <span className="text-[11px] text-muted-foreground font-medium">{label}</span>
      <div
        className="ui-radius-sm text-xs font-mono bg-surface-alt px-2 py-1 text-compare-a truncate"
        title={strA}
      >
        {strA}
        {unit && strA !== '—' ? ` ${unit}` : ''}
      </div>
      <div className="flex justify-center">
        {isSame ? (
          <Equal className="w-3 h-3 text-success" />
        ) : isDifferent ? (
          <ArrowUpDown className="w-3 h-3 text-warning" />
        ) : (
          <span className="w-3 h-3" />
        )}
      </div>
      <div
        className={cn(
          'ui-radius-sm text-xs font-mono px-2 py-1 truncate',
          isDifferent ? 'bg-compare-b/20 text-compare-b' : 'bg-surface-alt text-compare-b',
        )}
        title={strB}
      >
        {strB}
        {unit && strB !== '—' ? ` ${unit}` : ''}
      </div>
    </div>
  )
}

export function MetadataComparison() {
  if (import.meta.env.VITE_PLAYBACK_RENDER_DIAGNOSTIC === '1')
    countPlaybackRender('MetadataComparison')
  const [isExpanded, setIsExpanded] = useState(false)
  const [metadataA, setMetadataA] = useState<ExtendedMetadata | null>(null)
  const [metadataB, setMetadataB] = useState<ExtendedMetadata | null>(null)
  const [isLoading, setIsLoading] = useState(false)

  const { tracks } = useTimelineStore()
  const { getFile } = useMediaStore()

  const trackA = tracks.find((t) => t.type === 'a')
  const trackB = tracks.find((t) => t.type === 'b')
  const clipA = trackA?.clips[0]
  const clipB = trackB?.clips[0]
  const mediaA = clipA ? (getFile(clipA.mediaId) ?? null) : null
  const mediaB = clipB ? (getFile(clipB.mediaId) ?? null) : null

  // Extract metadata when media changes
  useEffect(() => {
    let cancelled = false

    const extract = async () => {
      setIsLoading(true)
      const [mA, mB] = await Promise.all([
        mediaA ? extractMetadata(mediaA) : Promise.resolve(null),
        mediaB ? extractMetadata(mediaB) : Promise.resolve(null),
      ])
      if (cancelled) return
      setMetadataA(mA)
      setMetadataB(mB)
      setIsLoading(false)
    }

    void extract()
    return () => {
      cancelled = true
    }
  }, [mediaA, mediaB])

  if (!mediaA && !mediaB) {
    return null
  }

  const primaryType = mediaA?.type || mediaB?.type

  // Count differences
  const countDifferences = () => {
    if (!metadataA || !metadataB) return 0
    let count = 0
    const keys: (keyof ExtendedMetadata)[] = [
      'resolution',
      'duration',
      'size',
      'format',
      'bitrate',
      'frameRate',
      'aspectRatio',
      'sampleRate',
      'channels',
    ]
    keys.forEach((key) => {
      const vA = metadataA[key]
      const vB = metadataB[key]
      if (vA && vB && vA !== vB) count++
    })
    return count
  }

  const diffCount = countDifferences()

  return (
    <div className="relative">
      <button
        onClick={() => setIsExpanded(!isExpanded)}
        className={cn(
          'flex items-center gap-2 px-3 py-1.5 transition-colors text-sm border',
          isExpanded ? 'surface-active border-primary/50' : 'surface-control',
        )}
      >
        <FileSearch className="w-4 h-4 text-muted-foreground" />
        <span className="text-xs font-medium text-muted-foreground hidden lg:inline">Metadata</span>
        {/* Keep header compact: avoid showing filenames / diff count here */}

        <ChevronDown
          className={cn(
            'w-3.5 h-3.5 text-muted-foreground transition-transform',
            isExpanded && 'rotate-180',
          )}
        />
      </button>

      {isExpanded && (
        <ElevatedSurface asChild offset={1}>
          <div className="ui-radius-lg absolute top-full left-1/2 -translate-x-1/2 mt-2 border border-transparent z-50 w-[480px] max-h-[70vh] overflow-hidden flex flex-col">
            {/* Header */}
            <div className="surface-control p-3 border-b border-border">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
                  <FileSearch className="w-4 h-4" />
                  File Metadata Comparison
                </h3>
                <button
                  onClick={() => setIsExpanded(false)}
                  className="surface-control ui-radius-sm border p-1 transition-colors"
                >
                  <ChevronDown className="w-4 h-4 rotate-180" />
                </button>
              </div>

              {/* Column headers */}
              <div className="grid grid-cols-[100px_1fr_24px_1fr] gap-2 mt-3 text-[10px] uppercase tracking-wider text-muted-foreground font-medium">
                <span>Property</span>
                <span className="text-compare-a">Media A</span>
                <span></span>
                <span className="text-compare-b">Media B</span>
              </div>
            </div>

            {/* Content */}
            <div className="flex-1 overflow-y-auto p-3">
              {isLoading ? (
                <div className="flex items-center justify-center py-8">
                  <div className="w-6 h-6 border-2 border-primary border-t-transparent rounded-full animate-spin" />
                </div>
              ) : (
                <div className="space-y-1">
                  {/* Common metadata */}
                  <ComparisonRow
                    label="File Name"
                    valueA={metadataA?.name}
                    valueB={metadataB?.name}
                  />
                  <ComparisonRow
                    label="Format"
                    valueA={metadataA?.format}
                    valueB={metadataB?.format}
                  />
                  <ComparisonRow
                    label="File Size"
                    valueA={metadataA?.size}
                    valueB={metadataB?.size}
                  />
                  <ComparisonRow
                    label="Modified"
                    valueA={metadataA?.lastModified}
                    valueB={metadataB?.lastModified}
                  />

                  {/* Video/Image metadata */}
                  {(primaryType === 'video' || primaryType === 'image') && (
                    <>
                      <div className="h-2" />
                      <ComparisonRow
                        label="Resolution"
                        valueA={metadataA?.resolution}
                        valueB={metadataB?.resolution}
                      />
                      <ComparisonRow
                        label="Aspect Ratio"
                        valueA={metadataA?.aspectRatio}
                        valueB={metadataB?.aspectRatio}
                      />
                    </>
                  )}

                  {/* Video/Audio metadata */}
                  {primaryType === 'video' && (
                    <>
                      <div className="h-2" />
                      <ComparisonRow
                        label="Duration"
                        valueA={metadataA?.duration}
                        valueB={metadataB?.duration}
                      />
                      <ComparisonRow
                        label="Bitrate"
                        valueA={metadataA?.bitrate}
                        valueB={metadataB?.bitrate}
                      />
                    </>
                  )}

                  {(mediaA?.type === 'video' || mediaB?.type === 'video') && (
                    <ComparisonRow
                      label="Frame Rate"
                      valueA={metadataA?.frameRate}
                      valueB={metadataB?.frameRate}
                    />
                  )}

                  {/* Audio specific */}
                  {primaryType === 'video' && (
                    <>
                      <ComparisonRow
                        label="Sample Rate"
                        valueA={metadataA?.sampleRate}
                        valueB={metadataB?.sampleRate}
                      />
                      <ComparisonRow
                        label="Channels"
                        valueA={metadataA?.channels}
                        valueB={metadataB?.channels}
                      />
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="surface-control p-2 border-t border-border flex items-center justify-between text-[10px] text-muted-foreground">
              <div className="flex items-center gap-3">
                <span className="flex items-center gap-1">
                  <Equal className="w-3 h-3 text-success" /> Same
                </span>
                <span className="flex items-center gap-1">
                  <ArrowUpDown className="w-3 h-3 text-warning" /> Different
                </span>
              </div>
              {diffCount > 0 && (
                <span className="text-warning font-medium">{diffCount} differences found</span>
              )}
            </div>
          </div>
        </ElevatedSurface>
      )}
    </div>
  )
}
