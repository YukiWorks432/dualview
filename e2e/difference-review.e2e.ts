import { readFile } from 'node:fs/promises'

import { expect, test, type Locator, type Page } from '@playwright/test'

async function waitForProject(page: Page) {
  // プロジェクト作成は初期描画のあとに完了する。
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { usePersistenceStore } = await import('/src/stores/persistenceStore.ts')
        const project = usePersistenceStore.getState()
        return Boolean(project.currentProjectId) && !project.isLoading
      }),
    )
    .toBe(true)
}

async function start(page: Page) {
  await page.goto('/')
  await waitForProject(page)
  await page.evaluate(async () => {
    const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
    const { useTimelineDiffStore } = await import('/src/stores/timelineDiffStore.ts')
    useTimelineStore.setState({ duration: 300 })
    useTimelineDiffStore.getState().beginAnalysis('scan', 'fixture')
  })
}

// 未解析の時間を挟んで、後半の結果から先に届く状況を再現する。
async function receive(page: Page, seconds: number[], overview = false) {
  await page.evaluate(
    async ({ seconds, overview }) => {
      const { useTimelineDiffStore } = await import('/src/stores/timelineDiffStore.ts')
      const store = useTimelineDiffStore.getState()
      for (const second of seconds) {
        const frame = {
          startTime: second,
          endTime: second + 1,
          sampleTime: second + 0.5,
          status: 'compared' as const,
          differenceRate: 0.12,
        }
        if (overview) store.receiveOverview('scan', second, frame)
        else store.receiveFrames('scan', { startIndex: second, frames: [frame] }, 300)
      }
    },
    { seconds, overview },
  )
}

test('keeps a selected result in the same slot while earlier intervals arrive', async ({
  page,
}) => {
  await start(page)
  await receive(page, [150, 153, 156, 159, 162, 165, 168, 171, 180, 183, 290, 293, 296])
  await page.evaluate(async () => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    usePlaybackStore.getState().seek(290.5, { exact: true })
  })
  await page.getByRole('button', { name: 'Difference list' }).click()
  const dialog = page.getByRole('dialog', { name: 'Difference list' })
  const row = dialog.getByRole('button', { name: /Start 290\.000 s/ })
  await expect(row).toBeFocused()
  await expect(row).toBeInViewport()
  const slot = dialog.getByRole('listitem').nth(2)
  await expect(slot).toContainText('290.000 s')
  await receive(page, [3, 6, 9, 12, 15, 18, 21, 24, 27])
  await expect(slot).toContainText('290.000 s')
  await expect(row).toBeFocused()
  await expect(row).toBeInViewport()
  await row.press('Enter')
  await expect(dialog).toBeHidden()
})

test('keeps the focused result when the previewed candidate is confirmed on another page', async ({
  page,
}) => {
  await start(page)
  await receive(page, [1, 3, 5, 7, 9, 11, 13, 15])
  await receive(page, [290], true)
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await page.getByRole('option', { name: /04:50\.50/ }).click()
  await page.getByRole('button', { name: 'Difference list' }).click()
  const dialog = page.getByRole('dialog', { name: 'Difference list' })
  const first = dialog.getByRole('button', { name: /Start 1\.000 s/ })
  await first.focus()
  await expect(first).toBeFocused()
  await receive(page, [290])
  await expect(dialog.getByRole('status')).toContainText('9 highlighted intervals')
  await expect(first).toBeFocused({ timeout: 2000 })
  await page.keyboard.press('Enter')
  await expect(dialog).toBeHidden()
  expect(
    await page.evaluate(async () => {
      const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
      return usePlaybackStore.getState().currentTime
    }),
  ).toBe(1.5)
})

test('pins the row reached by Tab even when its start time changes', async ({ page }) => {
  await start(page)
  await receive(page, [10, 20, 30, 40, 50, 60, 70, 80])
  await page.getByRole('button', { name: 'Next highlighted interval' }).click()
  await page.getByRole('button', { name: 'Difference list' }).click()
  const dialog = page.getByRole('dialog', { name: 'Difference list' })
  const slot = dialog.getByRole('listitem').nth(1).getByRole('button')
  await expect(dialog.getByRole('listitem').first().getByRole('button')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(slot).toBeFocused()
  await expect(slot).toContainText('Start 20.000 s')
  await receive(page, [1, 3, 5, 7, 12, 14, 16, 18, 19])
  await expect(slot).toContainText('Start 18.000 s', { timeout: 2000 })
  await expect(slot).toContainText('Duration 3.000 s')
  await expect(slot).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(dialog).toBeHidden()
})

test('shows earlier results even if all intervals fit on one page', async ({ page }) => {
  await start(page)
  await receive(page, [290])
  await page.getByRole('button', { name: 'Next highlighted interval' }).click()
  await page.getByRole('button', { name: 'Difference list' }).click()
  const dialog = page.getByRole('dialog', { name: 'Difference list' })
  const last = dialog.getByRole('button', { name: /Start 290\.000 s/ })
  await expect(last).toBeFocused()
  await receive(page, [3, 6])
  await expect(dialog.getByRole('listitem').first()).toContainText('290.000 s')
  await dialog.getByRole('button', { name: 'Previous page' }).click()
  await expect(dialog.getByRole('button', { name: /Start 3\.000 s/ })).toBeFocused()
  await expect(dialog.getByRole('button', { name: /Start 6\.000 s/ })).toBeVisible()
})

test('review distinguishes samples, tracks the selected frame and advances through unreviewed intervals', async ({
  page,
}) => {
  await start(page)
  await receive(page, [2, 8, 12])
  await receive(page, [5, 10], true)
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  const panel = page.getByRole('region', { name: 'Difference review' })
  const list = panel.getByRole('listbox')
  const active = list.getByRole('option', { selected: true })
  const playhead = () =>
    page.evaluate(
      async () =>
        (await import('/src/stores/playbackStore.ts')).usePlaybackStore.getState().currentTime,
    )
  await expect(list.getByRole('option')).toHaveCount(5)
  await expect(panel).toContainText('0 / 3 reviewed')
  await expect(panel).toContainText('2 candidates')
  await expect(panel.getByRole('progressbar', { name: 'Scan progress' })).toHaveAttribute(
    'aria-valuenow',
    '1',
  )
  await list.getByRole('option', { name: /00:05\.50/ }).click()
  await expect.poll(playhead).toBe(5.5)
  await expect(panel.getByRole('button', { name: 'Review & next' })).toBeDisabled()
  await page.keyboard.press('Enter')
  await expect(active).toContainText('Candidate')
  await receive(page, [5])
  await expect(active).toContainText('To review')
  await expect(list.getByRole('option')).toHaveCount(5)
  await expect(list).toBeFocused()
  await page.keyboard.press('Shift+Enter')
  await expect.poll(playhead).toBe(8.5)
  await page.keyboard.press('Enter')
  await expect.poll(playhead).toBe(12.5)
  await expect(panel).toContainText('1 / 4 reviewed')
  await expect(panel).toContainText('1 candidate')
  await expect(page.getByRole('button', { name: 'Open difference review' })).toContainText('1/4')
  await expect(list.getByRole('option', { name: /00:05.00/ })).toContainText('Held')
  await panel.getByRole('button', { name: 'Review & next' }).click()
  await expect.poll(playhead).toBe(2.5)
  await page.getByRole('button', { name: 'Media', exact: true }).click()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await expect(panel).toContainText('2 / 4 reviewed')
  await panel.getByRole('button', { name: 'Held 1' }).click()
  await expect(list.getByRole('option')).toHaveCount(1)
  await list.getByRole('option').click()
  await panel.getByRole('button', { name: 'Reopen' }).click()
  await panel.getByRole('button', { name: 'To review 2' }).click()
  await expect(list.getByRole('option')).toHaveCount(2)
  await expect(active).toContainText('00:05.00')
})

async function selectLateCandidate(page: Page) {
  await start(page)
  await receive(page, [290], true)
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  const list = page.getByRole('listbox', { name: 'Review differences' })
  const active = list.getByRole('option', { selected: true })
  await list.getByRole('option').click()
  return { list, active }
}

test('preview remains visible when results earlier than the current selection arrive', async ({
  page,
}) => {
  const { list, active } = await selectLateCandidate(page)
  await expect(active).toContainText('Candidate')
  const top = (await active.boundingBox())!.y
  await receive(page, [1])
  await expect(list.getByRole('option')).toHaveCount(2)
  expect(Math.abs((await active.boundingBox())!.y - top)).toBeLessThan(1)
  await receive(page, [3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31, 33, 35, 37, 39, 290])
  await expect(active).toContainText('04:50.00')
  expect(Math.abs((await active.boundingBox())!.y - top)).toBeLessThan(1)
  await expect(active).toBeInViewport({ ratio: 1 })
  await expect(list).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(active).toContainText('00:01.00')
  await expect(active).toBeInViewport({ ratio: 1 })
})

async function scrollUp(list: Locator, pixels: number | 'top') {
  await list.evaluate(async (el, amount) => {
    const scrolled = new Promise<void>((resolve) => {
      el.addEventListener('scroll', () => resolve(), { once: true })
    })
    el.scrollTop = amount === 'top' ? 0 : el.scrollTop - amount
    await scrolled
  }, pixels)
}

for (const scroll of [0, 150]) {
  test(`preserves selection after scrolling ${scroll}px when earlier samples merge`, async ({
    page,
  }) => {
    const { list, active } = await selectLateCandidate(page)
    const top = (await active.boundingBox())!.y
    const earlier = [1, 2, 3, 4, 5, 6, 7, 8]
    await receive(page, earlier, true)
    await expect(list.getByRole('option')).toHaveCount(9)
    expect(Math.abs((await active.boundingBox())!.y - top)).toBeLessThan(1)
    if (scroll) {
      await scrollUp(list, scroll)
      expect((await active.boundingBox())!.y).toBeCloseTo(top + scroll, 0)
    }
    await receive(page, earlier)
    await expect(list.getByRole('option')).toHaveCount(2)
    await expect(active).toContainText('04:50.50')
    expect(Math.abs((await active.boundingBox())!.y - top - scroll)).toBeLessThan(1)
  })
}

test('keeps earlier results visible when the selected candidate is scrolled out of view', async ({
  page,
}) => {
  const { list, active } = await selectLateCandidate(page)
  const earlier = [1, 2, 3, 4, 5, 6, 7, 8]
  await receive(page, earlier, true)
  await expect(list.getByRole('option')).toHaveCount(9)
  await scrollUp(list, 'top')
  const first = list.getByRole('option').first()
  await expect(first).toBeInViewport({ ratio: 1 })
  await expect(active).not.toBeInViewport()
  await receive(page, earlier)
  await expect(list.getByRole('option')).toHaveCount(2)
  await expect(first).toContainText('00:01.00')
  await expect(active).toContainText('04:50.50')
  await expect(first).toBeInViewport({ ratio: 1, timeout: 2000 })
})

test('loops just the selected interval and keeps the original loop when moving on', async ({
  page,
}) => {
  await start(page)
  await receive(page, [2, 8])
  await receive(page, [5], true)
  await page.evaluate(async () => {
    const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
    useTimelineStore.setState({ loopRegion: { inPoint: 40, outPoint: 41 } })
  })
  await page.getByRole('button', { name: 'Open difference review' }).click()
  const panel = page.getByRole('region', { name: 'Difference review' })
  const list = panel.getByRole('listbox')
  const loop = panel.getByRole('button', { name: /Loop ±0.5/ })
  const read = () =>
    page.evaluate(async () => {
      const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
      const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
      const { isPlaying, currentTime, seekRevision } = usePlaybackStore.getState()
      return { isPlaying, currentTime, seekRevision, loop: useTimelineStore.getState().loopRegion }
    })
  await list.getByRole('option', { name: /00:05/ }).click()
  await expect(loop).toBeDisabled()
  await list.press('ArrowUp')
  expect((await read()).isPlaying).toBe(false)
  await list.press('Space')
  await expect(panel.getByRole('button', { name: /Stop loop/ })).toBeVisible()
  const initial = await read()
  expect(initial.isPlaying).toBe(true)
  expect(initial.loop).toEqual({ inPoint: 40, outPoint: 41 })
  await expect.poll(async () => (await read()).seekRevision).toBeGreaterThan(initial.seekRevision)
  const wrapped = await read()
  expect(wrapped.currentTime).toBeGreaterThanOrEqual(1.5)
  expect(wrapped.currentTime).toBeLessThan(3.5)
  await expect(list.getByRole('option', { selected: true })).toContainText('00:02')
  await list.press('Enter')
  expect(await read()).toMatchObject({ currentTime: 8.5, isPlaying: false, loop: initial.loop })
  await loop.click()
  await list.press('Escape')
  expect(await read()).toMatchObject({ currentTime: 8.5, isPlaying: false, loop: initial.loop })
  await loop.click()
  await page.locator('[data-timeline-panel]').press('Escape')
  expect(await read()).toMatchObject({ currentTime: 8.5, isPlaying: false, loop: initial.loop })
  await loop.click()
  await receive(page, [9, 10])
  await expect(loop).toBeEnabled()
  expect(await read()).toMatchObject({ currentTime: 8.5, isPlaying: false, loop: initial.loop })
  await expect(panel).toContainText('3.000 s')
  await loop.click()
  await page.getByRole('button', { name: 'Media', exact: true }).click()
  expect(await read()).toMatchObject({ isPlaying: false, loop: initial.loop })
})

test('returns to the selected frame when a longer interval leaves the held filter', async ({
  page,
}) => {
  await start(page)
  await receive(page, [8])
  await page.getByRole('button', { name: 'Open difference review' }).click()
  const panel = page.getByRole('region', { name: 'Difference review' })
  await panel.getByRole('option').click()
  await panel.getByRole('listbox').press('Shift+Enter')
  await panel.getByRole('button', { name: 'Held 1' }).click()
  await panel.getByRole('button', { name: /Loop ±0.5/ }).click()
  await expect(panel.getByRole('button', { name: /Stop loop/ })).toBeVisible()
  await receive(page, [9])
  await expect(panel.getByRole('button', { name: 'Held 0' })).toBeVisible()
  expect(
    await page.evaluate(async () => {
      const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
      const { currentTime, isPlaying } = usePlaybackStore.getState()
      return { currentTime, isPlaying }
    }),
  ).toEqual({ currentTime: 8.5, isPlaying: false })
})

test('keeps decisions when the drawer closes and confines shortcuts to the focused list', async ({
  page,
}) => {
  await start(page)
  await receive(page, [1, 3, 6])
  await page.setViewportSize({ width: 375, height: 700 })
  await page.getByRole('button', { name: 'Toggle sidebar', exact: true }).click()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  const panel = page.getByRole('region', { name: 'Difference review' })
  const list = panel.getByRole('listbox')
  await expect(panel.getByRole('button', { name: 'Review & next' })).toBeInViewport({ ratio: 1 })
  await list.press('ArrowDown')
  await expect(list.getByRole('option', { selected: true })).toContainText('00:01.00')
  await page.keyboard.press('Shift+Enter')
  await expect(list.getByRole('option', { selected: true })).toContainText('00:03.00')
  await panel.getByRole('button', { name: 'All', exact: true }).press('Enter')
  await expect(panel).toContainText('0 / 3 reviewed')
  await page.getByTitle('Close Sidebar', { exact: true }).click()
  await page.getByRole('button', { name: 'Open difference review' }).click()
  await expect(panel.getByRole('button', { name: 'Held 1' })).toBeInViewport({ ratio: 1 })
  await page.getByTitle('Close Sidebar', { exact: true }).click()
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await expect(panel.getByRole('button', { name: 'Held 1' })).toBeVisible()
  await expect(list.getByRole('option', { selected: true })).toContainText('00:03.00')
  await list.press('Enter')
  await expect(list.getByRole('option', { selected: true })).toContainText('00:06.00')
  await page.keyboard.press('Enter')
  await expect(panel).toContainText('2 / 3 reviewed')
  await expect(panel.getByRole('button', { name: 'To review 0' })).toBeVisible()
})

test('restores a held comment after reopening the project and exports the confirmed interval', async ({
  page,
}) => {
  await page.goto('/')
  await waitForProject(page)
  const files = await Promise.all(
    ['difference-a.webm', 'difference-brief.webm'].map(async (name) => ({
      name,
      bytes: [...(await readFile('e2e/fixtures/' + name))],
    })),
  )
  await page.evaluate(async (files) => {
    const { usePersistenceStore } = await import('/src/stores/persistenceStore.ts')
    const { useMediaStore } = await import('/src/stores/mediaStore.ts')
    const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
    const project = usePersistenceStore.getState()
    project.updateProjectMetadata({ name: 'Review clips' })
    for (const [i, { name, bytes }] of files.entries()) {
      const file = new File([new Uint8Array(bytes)], name, { type: 'video/webm' })
      const media = await useMediaStore.getState().addFile(file, undefined, true)
      useTimelineStore.getState().addClip(i ? 'track-b' : 'track-a', media!.id, 0, 0.75)
    }
    if (!(await project.saveCurrentProject())) throw new Error('Failed to save clips')
  }, files)

  const panel = page.getByRole('region', { name: 'Difference review' })
  const note = panel.getByRole('textbox', { name: 'Hold comment' })
  const csv = panel.getByRole('button', { name: 'Export held intervals as CSV' })
  await page.getByRole('button', { name: 'Open difference review' }).click()
  await expect(panel).toContainText('Scan complete')
  await panel.getByRole('button', { name: 'To review 1' }).click()
  await panel.getByRole('option').click()
  await panel.getByRole('button', { name: 'Hold and comment' }).click()
  await expect(note).toBeFocused()
  await note.fill('  =1+2, "要確認"')
  await note.press('Enter')
  await note.pressSequentially('clip B')
  await expect(note).toHaveValue('  =1+2, "要確認"\nclip B')

  await page.reload()
  await waitForProject(page)
  await page.getByTitle('Open Projects', { exact: true }).click()
  await page.getByRole('button', { name: 'Select project Review clips', exact: true }).click()
  await page.getByRole('button', { name: 'Open', exact: true }).click()
  await page.getByRole('button', { name: 'Open difference review' }).click()
  await panel.getByRole('option', { name: /Held/ }).click()
  await expect(note).toHaveValue('  =1+2, "要確認"\nclip B')
  const pending = page.waitForEvent('download')
  await csv.click()
  const download = await pending
  expect(download.suggestedFilename()).toBe('held-intervals.csv')
  expect(await readFile(await download.path(), 'utf8')).toBe(
    '\uFEFFstart_seconds,end_seconds,peak_seconds,difference_percent,comment\r\n' +
      '0.25,0.5,0.375,100.0000,"\'  =1+2, ""要確認""\nclip B"\r\n',
  )
  await panel.getByRole('button', { name: 'Reopen' }).click()
  await expect(csv).toBeDisabled()
})

test('preloads only the next two available thumbnail sets in decision order', async ({ page }) => {
  await start(page)
  await receive(page, [2, 4, 6, 8, 10])
  await receive(page, [3], true)
  await page.evaluate(async () => {
    const { useTimelineDiffStore } = await import('/src/stores/timelineDiffStore.ts')
    const store = useTimelineDiffStore.getState()
    const canvas = new OffscreenCanvas(4, 2)
    canvas.getContext('2d')!.fillRect(0, 0, 4, 2)
    const image = await canvas.convertToBlob()
    for (const time of [2, 3, 4, 6, 8, 10])
      store.receiveThumbnail('fixture', store.colorThreshold, {
        sampleTime: time + 0.5,
        images: [image, image, image],
      })
    store.markInterval(store.segments[1], 'held')
    store.markInterval(store.segments[3], 'reviewed')
  })
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  const list = page.getByRole('listbox', { name: 'Review differences' })
  const eager = list.getByRole('option').filter({ has: page.locator('img[loading=eager]') })
  await list.getByRole('option', { name: /00:02.00/ }).click()
  await expect(eager).toHaveText([/00:06.00/, /00:10.00/])
  await expect
    .poll(() =>
      eager
        .locator('img[loading=eager]')
        .evaluateAll(
          (images: HTMLImageElement[]) => images.filter((image) => image.naturalWidth === 4).length,
        ),
    )
    .toBe(6)
  await list.press('Shift+Enter')
  await expect(list.getByRole('option', { selected: true })).toContainText('00:06.00')
  await expect(eager).toHaveText([/00:10.00/])
  await page.getByRole('button', { name: 'Held 2' }).click()
  await list.getByRole('option', { name: /00:04.00/ }).click()
  await expect(eager).toHaveText([/00:02.00/])
})
