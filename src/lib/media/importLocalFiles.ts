import { isMediaImportCurrent, useMediaStore } from '../../stores/mediaStore'
import type { MediaFile } from '../../types'
import { isSupportedMediaFile } from './fileTypes'
import { captureMediaImport } from './importRequest'

function reportImportIssue(type: 'unsupported' | 'failed', name: string) {
  useMediaStore.setState((state) => ({
    importIssues: {
      ...state.importIssues,
      [type]: [...state.importIssues[type], name],
    },
  }))
}

export async function importLocalFiles(
  files: ArrayLike<File>,
  onImported: (media: MediaFile, index: number) => void,
  onProgress?: (current: number) => void,
) {
  const request = captureMediaImport()
  const store = useMediaStore.getState()
  let imported = 0

  for (const [index, file] of Array.from(files).entries()) {
    if (request.aborted) return
    onProgress?.(index + 1)
    if (!isSupportedMediaFile(file)) {
      reportImportIssue('unsupported', file.name)
      continue
    }

    let media: MediaFile | null
    try {
      media = await store.addFile(file, request)
    } catch {
      if (!request.aborted) reportImportIssue('failed', file.name)
      continue
    }
    if (isMediaImportCurrent(media, request)) onImported(media, imported++)
  }
}
