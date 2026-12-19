import { isMediaImportCurrent, useMediaStore } from '../../stores/mediaStore'
import type { MediaFile } from '../../types'
import { isSupportedMediaFile } from './fileTypes'
import { captureMediaImport } from './importRequest'

export async function importLocalFiles(
  files: ArrayLike<File>,
  onImported: (media: MediaFile, index: number) => void,
  onProgress?: (current: number) => void,
) {
  const request = captureMediaImport()
  const store = useMediaStore.getState()
  const unsupported: string[] = []
  const failed: string[] = []
  let imported = 0

  for (const [index, file] of Array.from(files).entries()) {
    if (request.aborted) return
    onProgress?.(index + 1)
    if (!isSupportedMediaFile(file)) {
      unsupported.push(file.name)
      continue
    }

    let media: MediaFile | null
    try {
      media = await store.addFile(file, request)
    } catch {
      failed.push(file.name)
      continue
    }
    if (isMediaImportCurrent(media, request)) onImported(media, imported++)
  }

  if (!request.aborted && (unsupported.length || failed.length)) {
    useMediaStore.setState((state) => ({
      importIssues: {
        unsupported: [...state.importIssues.unsupported, ...unsupported],
        failed: [...state.importIssues.failed, ...failed],
      },
    }))
  }
}
