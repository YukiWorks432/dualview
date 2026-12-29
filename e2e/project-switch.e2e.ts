import path from 'node:path'

import { expect, test, type Page } from '@playwright/test'

async function openSavedProject(page: Page, name: string) {
  await page.getByTitle('Open Projects', { exact: true }).click()
  await page.getByRole('button', { name: `Select project ${name}`, exact: true }).click()
  await page.getByRole('button', { name: 'Open', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
}

test('使用中の項目を削除したら保存先を選んで編集を再開する', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await expect.poll(async () => (await projectSnapshot(page)).id).toBeTruthy()
  const deleted = await page.evaluate(async () => {
    const { usePersistenceStore: store } = await import('/src/stores/persistenceStore.ts')
    store.getState().updateProjectMetadata({ name: 'Keep' })
    return store.getState().createNewProject('Remove')
  })
  const markers = () =>
    page.evaluate(
      async () =>
        (await import('/src/stores/timelineStore.ts')).useTimelineStore.getState().markers,
    )
  await page.keyboard.press('m')
  await expect.poll(markers).toHaveLength(1)
  await page.getByTitle('Open Projects', { exact: true }).click()
  await page.getByRole('button', { name: 'Select project Remove', exact: true }).click()
  await page.getByRole('button', { name: 'Delete Remove', exact: true }).click()
  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect.poll(async () => (await projectSnapshot(page)).id).toBeNull()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('heading', { name: 'No project selected' })).toBeVisible()
  await expect(page.getByText('Saved locally', { exact: true })).toHaveCount(0)
  await page.getByRole('heading', { name: 'No project selected' }).click()
  await page.keyboard.press('Shift+/')
  await expect(page.getByRole('dialog', { name: 'Keyboard Shortcuts' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.keyboard.press('m')
  expect(await markers()).toEqual([])
  await page.getByTitle('Open Projects', { exact: true }).click()
  await expect(page.getByRole('button', { name: 'Select project Keep' })).toBeVisible()
  await page.getByRole('button', { name: 'New Project' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.evaluate(async () => {
    const { usePersistenceStore } = await import('/src/stores/persistenceStore.ts')
    usePersistenceStore.getState().updateProjectMetadata({ name: 'Restart' })
  })
  await page.locator('header').click()
  await page.keyboard.press('m')
  await expect.poll(markers).toMatchObject([{ time: 0, label: 'Marker 1' }])
  await expect(page.getByText('Saved locally', { exact: true })).toBeVisible()
  await page.reload()
  await expect.poll(async () => (await projectSnapshot(page)).id).toBeTruthy()
  await openSavedProject(page, 'Restart')
  expect(await markers()).toMatchObject([{ time: 0, label: 'Marker 1' }])
  expect(
    await page.evaluate(
      async (id) => !!(await (await import('/src/lib/indexedDB.ts')).getProject(id!)),
      deleted,
    ),
  ).toBe(false)
  await openSavedProject(page, 'Keep')
  expect(await markers()).toEqual([])
})

async function expectDecodedFixture(page: Page) {
  const video = page.locator('video[data-track="a"]').first()
  await expect(video).toBeVisible()
  // Inspect the decoded fixture itself rather than the preview's frame-callback bookkeeping.
  await expect
    .poll(() =>
      video.evaluate((element: HTMLVideoElement) => {
        if (element.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || element.seeking) return null
        const canvas = document.createElement('canvas')
        canvas.width = element.videoWidth
        canvas.height = element.videoHeight
        const context = canvas.getContext('2d')!
        context.fillStyle = 'red'
        context.fillRect(0, 0, canvas.width, canvas.height)
        context.drawImage(element, 0, 0)
        return [canvas.width, canvas.height, ...context.getImageData(32, 32, 1, 1).data]
      }),
    )
    .toEqual([64, 64, 0, 0, 0, 255])
}

async function projectSnapshot(page: Page) {
  return page.evaluate(async () => {
    const { usePersistenceStore } = await import('/src/stores/persistenceStore.ts')
    const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
    const { useMediaStore } = await import('/src/stores/mediaStore.ts')
    return {
      id: usePersistenceStore.getState().currentProjectId,
      name: usePersistenceStore.getState().projectMetadata?.name,
      status: usePersistenceStore.getState().saveStatus,
      clips: useTimelineStore.getState().tracks.flatMap((track) => track.clips),
      mediaIds: useMediaStore.getState().files.map((file) => file.id),
      selectedClipId: useTimelineStore.getState().selectedClipId,
      clipboardClipId: useTimelineStore.getState().clipboardClipId,
    }
  })
}

test('saves outgoing edits, reloads browser media and keeps Undo inside each project session', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await expect.poll(async () => (await projectSnapshot(page)).id).toBeTruthy()
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()
  await page.evaluate(async () => {
    const { usePersistenceStore } = await import('/src/stores/persistenceStore.ts')
    // Keep the debounce pending so the switch, not a lucky timer, must persist the edits.
    usePersistenceStore.setState({ _autoSaveDelay: 60_000 })
    usePersistenceStore.getState().updateProjectMetadata({ name: 'Persistence A' })
  })

  const chooserReady = page.waitForEvent('filechooser')
  await page.getByText('Media A', { exact: true }).last().click()
  await (
    await chooserReady
  ).setFiles(path.join(process.cwd(), 'e2e', 'fixtures', 'difference-a.webm'))
  await expect(page.locator('[data-clip]')).toHaveCount(1)
  await expectDecodedFixture(page)
  const a = await projectSnapshot(page)
  expect(a.status).toBe('unsaved')

  await page.locator('[data-clip]').click()
  await page.keyboard.press('Delete')
  await expect(page.locator('[data-clip]')).toHaveCount(0)
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(page.locator('[data-clip]')).toHaveCount(1)
  await page.locator('[data-clip]').click()
  await page.keyboard.press('Control+c')

  await page.getByTitle('Open Projects', { exact: true }).click()
  await page.getByRole('button', { name: 'New Project', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const b = await projectSnapshot(page)
  expect(b.id).not.toBe(a.id)
  expect(b.clips).toEqual([])
  expect(b.mediaIds).toEqual([])
  expect(b.selectedClipId).toBeNull()
  expect(b.clipboardClipId).toBeNull()
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Redo', exact: true })).toBeDisabled()
  await page.keyboard.press('Control+z')
  expect((await projectSnapshot(page)).clips).toEqual([])

  await openSavedProject(page, 'Persistence A')
  await page
    .getByLabel('difference-a.webmを再指定', { exact: true })
    .setInputFiles(path.join(process.cwd(), 'e2e/fixtures/difference-a.webm'))
  await expect(page.locator('[data-clip]')).toHaveCount(1)
  await expectDecodedFixture(page)
  expect((await projectSnapshot(page)).clips).toEqual(a.clips)
  expect((await projectSnapshot(page)).mediaIds).toEqual(a.mediaIds)
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeDisabled()

  await page.locator('[data-clip]').click()
  await page.keyboard.press('Delete')
  await expect(page.locator('[data-clip]')).toHaveCount(0)
  await page.keyboard.press('Control+z')
  await expect(page.locator('[data-clip]')).toHaveCount(1)
  await page.keyboard.press('Control+s')
  await expect.poll(async () => (await projectSnapshot(page)).status).toBe('saved')

  await page.reload()
  await expect.poll(async () => (await projectSnapshot(page)).id).toBeTruthy()
  await openSavedProject(page, 'Persistence A')
  await page
    .getByLabel('difference-a.webmを再指定', { exact: true })
    .setInputFiles(path.join(process.cwd(), 'e2e/fixtures/difference-a.webm'))
  await expect(page.locator('[data-clip]')).toHaveCount(1)
  await expectDecodedFixture(page)
  const reloaded = await projectSnapshot(page)
  expect(reloaded.id).toBe(a.id)
  expect(reloaded.clips).toEqual(a.clips)
  expect(reloaded.mediaIds).toEqual(a.mediaIds)
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeDisabled()
  await page.keyboard.press('Control+z')
  expect((await projectSnapshot(page)).clips).toEqual(a.clips)
})

test('不正な一覧項目を保持したまま正常な項目を検索し、取り込みを再試行できる', async ({ page }) => {
  await page.goto('/')
  await expect.poll(async () => (await projectSnapshot(page)).id).toBeTruthy()
  const data = await page.evaluate(async () => {
    const { usePersistenceStore } = await import('/src/stores/persistenceStore.ts')
    const { getProject, saveProjectWithMedia } = await import('/src/lib/indexedDB.ts')
    const store = usePersistenceStore.getState()
    const record = await getProject((await store.createNewProject('Healthy'))!)
    for (let index = 0; index < 12; index++) {
      await saveProjectWithMedia(
        { ...record!, id: `older-${index}`, name: `Older ${index}`, updatedAt: index + 1 },
        new Map(),
      )
    }
    await saveProjectWithMedia({ ...record!, id: 'broken', tags: JSON.parse('[42]') }, new Map())
    await saveProjectWithMedia(
      { ...record!, id: 'unindexed', updatedAt: JSON.parse('null') },
      new Map(),
    )
    return JSON.stringify({ version: 1, project: { ...record, name: 'Recovered' }, mediaFiles: [] })
  })
  await page.reload()
  await expect.poll(async () => (await projectSnapshot(page)).id).toBeTruthy()
  await page.getByTitle('Open Projects', { exact: true }).click()
  await expect(page.getByText(/invalid metadata: 2/)).toBeVisible()
  const choose = async (text: string) => {
    const chooser = page.waitForEvent('filechooser')
    await page.getByRole('button', { name: 'Import', exact: true }).click()
    await (
      await chooser
    ).setFiles({
      name: 'project.dualview',
      mimeType: 'application/json',
      buffer: Buffer.from(text),
    })
  }
  await page
    .getByRole('button', { name: 'Select project Older 0', exact: true })
    .scrollIntoViewIfNeeded()
  await expect(page.getByText(/invalid metadata: 2/)).not.toBeInViewport()
  await choose('{')
  await expect(page.getByRole('alert')).toContainText('JSON')
  await expect(page.getByRole('alert')).toBeInViewport()
  await choose(data)
  await expect(page.getByRole('button', { name: 'Select project Recovered' })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await page.getByRole('searchbox').fill('healthy')
  await page.getByRole('button', { name: 'Select project Healthy' }).click()
  await page.getByRole('button', { name: 'Open', exact: true }).click()
  await expect.poll(async () => (await projectSnapshot(page)).name).toBe('Healthy')
  expect(
    await page.evaluate(
      async () => (await (await import('/src/lib/indexedDB.ts')).getProject('broken'))?.tags,
    ),
  ).toEqual([42])
  expect(
    await page.evaluate(
      async () =>
        (await (await import('/src/lib/indexedDB.ts')).getProject('unindexed'))?.updatedAt,
    ),
  ).toBeNull()
})

test('shows a failed load in the project dialog and allows retry without losing the current edit', async ({
  page,
}) => {
  await page.goto('/')
  await expect.poll(async () => (await projectSnapshot(page)).id).toBeTruthy()
  const brokenId = await page.evaluate(async () => {
    const { usePersistenceStore } = await import('/src/stores/persistenceStore.ts')
    const { getProject, saveProjectWithMedia } = await import('/src/lib/indexedDB.ts')
    const store = usePersistenceStore.getState()
    const id = await store.createNewProject('Retry destination')
    const record = await getProject(id!)
    await store.createNewProject('Keep this edit')
    await saveProjectWithMedia({ ...record!, projectSettings: '{' }, new Map())
    usePersistenceStore.setState({ _autoSaveDelay: 60_000 })
    store.updateProjectMetadata({ description: 'must survive the failed load' })
    return id!
  })
  const before = await projectSnapshot(page)
  await page.getByTitle('Open Projects', { exact: true }).click()
  await page.getByRole('button', { name: 'Select project Retry destination', exact: true }).click()
  await page.getByRole('button', { name: 'Open', exact: true }).click()
  await expect(page.getByRole('alert')).toBeVisible()
  expect((await projectSnapshot(page)).id).toBe(before.id)
  expect((await projectSnapshot(page)).name).toBe('Keep this edit')
  await page.evaluate(async (id) => {
    const { getProject, saveProjectWithMedia } = await import('/src/lib/indexedDB.ts')
    const record = await getProject(id)
    await saveProjectWithMedia({ ...record!, projectSettings: '{}' }, new Map())
  }, brokenId)
  await page.getByRole('button', { name: 'Open', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect((await projectSnapshot(page)).id).toBe(brokenId)
})
