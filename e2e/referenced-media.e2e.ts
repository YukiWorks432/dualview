import { expect, test, type Page } from '@playwright/test'

const png =
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR4nGMw7lj1nxLMMGrAqAGjBgwXAwAp1mQfKRGmRQAAAABJRU5ErkJggg=='

async function openEditor(page: Page) {
  await page.goto('/')
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { usePersistenceStore } = await import('/src/stores/persistenceStore.ts')
        return usePersistenceStore.getState().currentProjectId
      }),
    )
    .toBeTruthy()
}

test('参照素材の再読込と再指定でクリップを保持し、動画本体を保存しない', async ({ page }) => {
  await openEditor(page)
  const snapshot = await page.evaluate(async (data) => {
    const { useMediaStore } = await import('/src/stores/mediaStore.ts')
    const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
    const { usePersistenceStore } = await import('/src/stores/persistenceStore.ts')
    const { getProjectMediaBlobs } = await import('/src/lib/indexedDB.ts')
    const bytes = Uint8Array.from(atob(data), (byte) => byte.charCodeAt(0))
    const media = (await useMediaStore
      .getState()
      .addFile(new File([bytes], 'linked.png', { type: 'image/png' })))!
    useTimelineStore.getState().addClip('track-a', media.id, 0, 10)
    usePersistenceStore.getState().updateProjectMetadata({ name: 'Linked media test' })
    await usePersistenceStore.getState().saveCurrentProject()
    const id = usePersistenceStore.getState().currentProjectId!
    return { id, mediaId: media.id, blobs: (await getProjectMediaBlobs(id)).size }
  }, png)
  expect(snapshot.blobs).toBe(0)
  await page.reload()
  await expect(page.getByTitle('Open Projects', { exact: true })).toBeVisible()
  await page.getByTitle('Open Projects', { exact: true }).click()
  await page.getByRole('button', { name: 'Select project Linked media test', exact: true }).click()
  await page.getByRole('button', { name: 'Open', exact: true }).click()
  const input = page.getByLabel('linked.pngを再指定', { exact: true })
  await expect(input).toBeVisible()
  const retainedNativeDrop = await input.evaluate((element, png) => {
    const dataTransfer = new DataTransfer()
    const bytes = Uint8Array.from(atob(png), (byte) => byte.charCodeAt(0))
    dataTransfer.items.add(new File([bytes], 'linked.png', { type: 'image/png' }))
    return element.dispatchEvent(
      new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }),
    )
  }, png)
  expect(retainedNativeDrop).toBe(true)
  await input.setInputFiles({
    name: 'linked.png',
    mimeType: 'image/png',
    buffer: Buffer.from(png, 'base64'),
  })
  await expect(input).toHaveCount(0)
  const restored = await page.evaluate(async () => {
    const { useMediaStore } = await import('/src/stores/mediaStore.ts')
    const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
    return {
      media: useMediaStore.getState().files.map((file) => ({ id: file.id, status: file.status })),
      clips: useTimelineStore.getState().tracks.flatMap((track) => track.clips),
    }
  })
  expect(restored.media).toEqual([{ id: snapshot.mediaId, status: 'ready' }])
  expect(restored.clips).toHaveLength(1)
  expect(restored.clips[0].mediaId).toBe(snapshot.mediaId)
})

test('旧第1版の素材入りプロジェクトを読み込み、素材入りのまま書き出せる', async ({ page }) => {
  await openEditor(page)
  const result = await page.evaluate(async (data) => {
    const { usePersistenceStore } = await import('/src/stores/persistenceStore.ts')
    const { useMediaStore } = await import('/src/stores/mediaStore.ts')
    const { getProject } = await import('/src/lib/indexedDB.ts')
    const record = (await getProject(usePersistenceStore.getState().currentProjectId!))!
    const legacy = {
      version: 1,
      project: {
        ...record,
        mediaManifest: [{ id: 'legacy-image', name: 'legacy.png', type: 'image' }],
      },
      mediaFiles: [{ id: 'legacy-image', name: 'legacy.png', type: 'image/png', data }],
    }
    const id = await usePersistenceStore
      .getState()
      .importProject(new File([JSON.stringify(legacy)], 'legacy.dualview'))
    await usePersistenceStore.getState().loadProject(id)
    const media = useMediaStore.getState().files[0]
    const image = await createImageBitmap(media.file)
    const dimensions = [image.width, image.height]
    image.close()
    const exported = JSON.parse(await (await usePersistenceStore.getState().exportProject()).text())
    return {
      status: media.status,
      dimensions,
      version: exported.version,
      mediaFiles: exported.mediaFiles,
    }
  }, png)
  expect(result.status).toBe('ready')
  expect(result.dimensions).toEqual([16, 16])
  expect(result.version).toBe(1)
  expect(result.mediaFiles[0].data.split(',').at(-1)).toBe(png)
})

test('参照と埋め込みを同時に書き出し、参照を再指定してもトリムを維持する', async ({ page }) => {
  await openEditor(page)
  const result = await page.evaluate(async (data) => {
    const { usePersistenceStore: store } = await import('/src/stores/persistenceStore.ts')
    const { useMediaStore: media } = await import('/src/stores/mediaStore.ts')
    const { useTimelineStore: timeline } = await import('/src/stores/timelineStore.ts')
    const bytes = Uint8Array.from(atob(data), (byte) => byte.charCodeAt(0))
    const linked = (await media
      .getState()
      .addFile(new File([bytes], 'link.png', { type: 'image/png' })))!
    const embedded = (await media
      .getState()
      .addFile(new File([bytes], 'paste.png', { type: 'image/png' })))!
    media.setState({
      files: media
        .getState()
        .files.map((file) => (file.id === embedded.id ? { ...file, reference: undefined } : file)),
    })
    timeline.getState().addClip('track-a', linked.id, 0, 10)
    const clip = timeline.getState().tracks.flatMap((track) => track.clips)[0]
    timeline.getState().trimClip(clip.id, 'end', 7)
    const blob = await store.getState().exportProject()
    const output = JSON.parse(await blob.text())
    const id = await store.getState().importProject(new File([blob], 'mixed.dualview'))
    await store.getState().loadProject(id)
    return {
      version: output.version,
      files: output.mediaFiles.map((file: { name: string }) => file.name),
      embedded: media.getState().files.find((file) => file.id === embedded.id)?.status,
    }
  }, png)
  expect(result).toEqual({ version: 2, files: ['paste.png'], embedded: 'ready' })
  const input = page.getByLabel('link.pngを再指定', { exact: true })
  await input.setInputFiles({
    name: 'link.png',
    mimeType: 'image/png',
    buffer: Buffer.from(png, 'base64'),
  })
  await expect(input).toHaveCount(0)
  const clips = await page.evaluate(async () =>
    (await import('/src/stores/timelineStore.ts')).useTimelineStore
      .getState()
      .tracks.flatMap((track) => track.clips),
  )
  expect(clips).toMatchObject([{ startTime: 0, endTime: 7 }])
})

test('書き出し失敗を表示し、保存前の名前で再試行できる', async ({ page }) => {
  await openEditor(page)
  await page.evaluate(async () => {
    const { usePersistenceStore: store } = await import('/src/stores/persistenceStore.ts')
    await store.getState().createNewProject('Original')
    const { exportProject } = store.getState()
    store.setState({
      _autoSaveDelay: 60000,
      exportProject: async () => {
        store.setState({ exportProject })
        throw new Error('read failed')
      },
    })
    store.getState().updateProjectMetadata({ name: 'Renamed' })
  })
  await page.getByTitle('Open Projects', { exact: true }).click()
  await page.getByRole('button', { name: 'Select project Original' }).click()
  const button = page.getByRole('button', { name: 'Export Original' })
  await button.click()
  await expect(page.getByRole('alert')).toContainText('Could not export')
  const download = page.waitForEvent('download')
  await button.click()
  expect((await download).suggestedFilename()).toBe('Renamed.dualview')
  await expect(page.getByRole('alert')).toHaveCount(0)
})

for (const count of [1, 2]) {
  test(`読込準備中の画面から${count === 1 ? '個別' : '一括'}中止でき、待機素材を追加しない`, async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const NativeImage = window.Image
      window.Image = function () {
        const image = new NativeImage()
        Object.defineProperty(image, 'src', { get: () => '', set: () => {} })
        return image
      } as unknown as typeof Image
    })
    await page.goto('/')
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const { usePersistenceStore } = await import('/src/stores/persistenceStore.ts')
          return usePersistenceStore.getState().currentProjectId
        }),
      )
      .toBeTruthy()
    const chooser = page.waitForEvent('filechooser')
    await page.getByText('Media A', { exact: true }).last().click()
    await (
      await chooser
    ).setFiles(
      Array.from({ length: count }, (_, index) => ({
        name: `held-${index}.png`,
        mimeType: 'image/png',
        buffer: Buffer.from(png, 'base64'),
      })),
    )
    const activity = page.getByRole('region', { name: '素材の読み込み' })
    await expect(activity.getByRole('progressbar')).toBeVisible()
    await activity
      .getByRole('button', { name: count === 1 ? '中止' : 'すべて中止', exact: true })
      .click()
    await expect(activity).toHaveCount(0)
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const { useMediaStore } = await import('/src/stores/mediaStore.ts')
          const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
          return [
            useMediaStore.getState().files.length,
            useTimelineStore.getState().tracks.flatMap((track) => track.clips).length,
          ]
        }),
      )
      .toEqual([0, 0])
  })
}
