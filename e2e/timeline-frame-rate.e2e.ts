import { stat } from 'node:fs/promises'
import path from 'node:path'

import { expect, test, type Page } from '@playwright/test'

import { expectColor, upload } from './mediaPlayback'

async function openTimeline(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Hide filmstrip' }).click()
}

function playbackTime(page: Page) {
  return page.evaluate(async () => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    return usePlaybackStore.getState().currentTime
  })
}

async function observePresentedFrames(page: Page) {
  await page.addInitScript(() => {
    const observed = new WeakSet<HTMLVideoElement>()
    const observer = new MutationObserver(() => {
      for (const video of document.querySelectorAll<HTMLVideoElement>('video[data-track]')) {
        if (observed.has(video)) continue
        observed.add(video)
        const onFrame: VideoFrameRequestCallback = (_time, frame) => {
          video.dataset.presentedTime = String(frame.mediaTime)
          if (video.isConnected) video.requestVideoFrameCallback(onFrame)
        }
        video.requestVideoFrameCallback(onFrame)
      }
    })
    observer.observe(document, { childList: true, subtree: true })
  })
}

test('10 fpsの動画は20回目のフレーム送りで青に切り替わる', async ({ page }) => {
  await openTimeline(page)
  await upload(page, 'Media A', 'playback-colors.webm')
  await page.locator('[data-timeline-panel]').focus()
  for (let step = 1; step <= 20; step++) {
    await page.keyboard.press('PageDown')
    await expectColor(page, 'a', step < 20 ? 'red' : 'blue')
  }
  expect(await playbackTime(page)).toBe(2)
})

test('10 fpsと24 fpsを混在させても24 fpsの全フレームを通る', async ({ page }) => {
  await observePresentedFrames(page)
  await openTimeline(page)
  await upload(page, 'Media A', 'long-quality-high.webm')
  await upload(page, 'Media B', 'split-a.mp4')
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible({ timeout: 60_000 })
  await page.locator('[data-timeline-panel]').focus()

  const readPresented = () =>
    page.evaluate(() =>
      ['a', 'b'].map((track) => {
        const time = document.querySelector<HTMLVideoElement>(`video[data-track="${track}"]`)
          ?.dataset.presentedTime
        return time === undefined ? null : Math.round(Number(time) * 1000)
      }),
    )

  for (let frame = 0; frame < 96; frame++) {
    if (frame > 0) await page.keyboard.press('PageDown')
    expect(await playbackTime(page)).toBeCloseTo(frame / 24, 8)
    // The 24 fps WebM stores its picture timestamps to millisecond precision.
    // The 10 fps MP4 holds each picture for 100 ms.
    const aTimestampMs = Math.round((frame * 1000) / 24)
    const bTimestampMs = Math.floor((frame * 10) / 24) * 100
    await expect
      .poll(readPresented, { message: `presented frame ${frame}`, intervals: [10, 25, 50, 100] })
      .toEqual([aTimestampMs, bTimestampMs])
  }
})

test('30 fpsと29.97 fpsの比較で遅い素材の丸められたフレームも順に表示する', async ({ page }) => {
  await observePresentedFrames(page)
  await openTimeline(page)
  await upload(page, 'Media A', 'exact-30fps.mp4')
  await upload(page, 'Media B', 'quality-high.webm')
  await page.locator('[data-timeline-panel]').focus()
  const video = page.locator('video[data-track="b"]')
  const readTimestamp = async () => {
    const presented = await video.getAttribute('data-presented-time')
    return presented === null ? null : Math.round(Number(presented) * 1000)
  }

  // This WebM contains 45 frames at 30000/1001 fps with millisecond timestamps.
  // At 30 fps the first picture is presented twice, then each remaining picture appears once.
  const timestamps = [
    0,
    ...Array.from({ length: 45 }, (_, index) => Math.round((index * 1001) / 30)),
  ]
  for (const [frame, timestamp] of timestamps.entries()) {
    if (frame > 0) await page.keyboard.press('PageDown')
    expect(await playbackTime(page)).toBeCloseTo(frame / 30, 8)
    await expect.poll(readTimestamp, { message: `presented frame ${frame}` }).toBe(timestamp)
  }

  await page.evaluate(async () => {
    const { usePlaybackStore } = await import('/src/stores/playbackStore.ts')
    usePlaybackStore.getState().seek(0.1, { exact: true })
  })
  await expect.poll(readTimestamp).toBe(100)
})

test('映像の先頭が音声より10 ms遅れる24 fpsの動画を最後までコマ送りできる', async ({ page }) => {
  await observePresentedFrames(page)
  await openTimeline(page)
  await upload(page, 'Media A', 'delayed-24fps.mp4')
  await page.locator('[data-timeline-panel]').focus()
  const video = page.locator('video[data-track="a"]')
  const timestamps = [10, 52, 93, 135, 177, 218]

  for (const [frame, timestamp] of timestamps.entries()) {
    if (frame > 0) await page.keyboard.press('PageDown')
    expect(await playbackTime(page)).toBeCloseTo(frame / 24, 8)
    await expect
      .poll(async () => {
        const presented = await video.getAttribute('data-presented-time')
        return presented === null ? null : Math.round(Number(presented) * 1000)
      })
      .toBe(timestamp)
  }
})

test('旧プロジェクトのクリップ範囲を保持し、新しいフレームレートで先頭と終端へ移動する', async ({
  page,
}) => {
  await openTimeline(page)
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { usePersistenceStore } = await import('/src/stores/persistenceStore.ts')
        return usePersistenceStore.getState().currentProjectId
      }),
    )
    .toBeTruthy()
  const fixture = path.join(process.cwd(), 'e2e/fixtures/long-quality-high.webm')
  await page.evaluate(
    async (size) => {
      const { getProject } = await import('/src/lib/indexedDB.ts')
      const { usePersistenceStore } = await import('/src/stores/persistenceStore.ts')
      const store = usePersistenceStore.getState()
      const record = (await getProject(store.currentProjectId!))!
      const timeline = JSON.parse(record.timelineState)
      timeline.frameRate = 30
      timeline.tracks[0].clips = [
        {
          id: 'legacy-clip',
          mediaId: 'legacy-video',
          trackId: 'track-a',
          startTime: 0.1,
          endTime: 2.3,
          inPoint: 0.2,
          outPoint: 2.4,
        },
      ]
      const name = 'long-quality-high.webm'
      const id = await store.importProject(
        new File(
          [
            JSON.stringify({
              version: 2,
              project: {
                ...record,
                timelineState: JSON.stringify(timeline),
                mediaManifest: [
                  {
                    id: 'legacy-video',
                    name,
                    type: 'video',
                    reference: { name, type: 'video/webm', size, lastModified: 0 },
                  },
                ],
              },
              mediaFiles: [],
            }),
          ],
          'frame-rate.dualview',
        ),
      )
      await store.loadProject(id)
    },
    (await stat(fixture)).size,
  )
  const input = page.getByLabel('long-quality-high.webmを再指定', { exact: true })
  await input.setInputFiles(fixture)
  await expect(page.getByRole('region', { name: '素材の読み込み' })).toHaveCount(0)
  expect(
    await page.evaluate(async () => {
      const { useTimelineStore } = await import('/src/stores/timelineStore.ts')
      const { tracks, frameRate } = useTimelineStore.getState()
      return { clip: tracks[0].clips[0], frameRate }
    }),
  ).toMatchObject({
    frameRate: 24,
    clip: { startTime: 0.1, endTime: 2.3, inPoint: 0.2, outPoint: 2.4 },
  })

  await page.locator('[data-clip]').click()
  const timeline = page.locator('[data-timeline-panel]')
  await timeline.press('End')
  expect(await playbackTime(page)).toBeCloseTo(55 / 24, 8)
  await timeline.press('i')
  expect(await playbackTime(page)).toBeCloseTo(3 / 24, 8)
  await timeline.press('o')
  expect(await playbackTime(page)).toBeCloseTo(55 / 24, 8)
})
