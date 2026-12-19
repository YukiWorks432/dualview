import { useState, useCallback, useRef } from 'react'

import { importLocalFiles } from '../lib/media/importLocalFiles'
import { useTimelineStore } from '../stores/timelineStore'

interface UseDropZoneOptions {
  trackType: 'a' | 'b'
}

export function useDropZone({ trackType }: UseDropZoneOptions) {
  const [isDragOver, setIsDragOver] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setIsDragOver(true)
  }, [])

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    // Only set to false if we're leaving the drop zone entirely
    const rect = e.currentTarget.getBoundingClientRect()
    const x = e.clientX
    const y = e.clientY
    if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) {
      setIsDragOver(false)
    }
  }, [])

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    e.dataTransfer.dropEffect = 'copy'
  }, [])

  const placeFiles = useCallback(
    async (files: ArrayLike<File>) => {
      let nextStartTime = 0
      await importLocalFiles(files, (media) => {
        const { tracks, addClip } = useTimelineStore.getState()
        const track = tracks.find((item) => item.type === trackType)
        if (!track) return
        const duration = media.duration || 10
        addClip(track.id, media.id, nextStartTime, duration)
        nextStartTime += duration
      })
    },
    [trackType],
  )

  const handleDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
      setIsDragOver(false)
      await placeFiles(e.dataTransfer.files)
    },
    [placeFiles],
  )

  const handleFileInputChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.currentTarget.files ?? [])
      e.currentTarget.value = ''
      await placeFiles(files)
    },
    [placeFiles],
  )

  // Open file dialog
  const openFileDialog = useCallback(() => {
    fileInputRef.current?.click()
  }, [])

  return {
    isDragOver,
    fileInputRef,
    openFileDialog,
    handleFileInputChange,
    dropZoneProps: {
      onDragEnter: handleDragEnter,
      onDragLeave: handleDragLeave,
      onDragOver: handleDragOver,
      onDrop: handleDrop,
    },
  }
}
