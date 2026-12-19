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
  await openTimeline(page)
  await upload(page, 'Media A', 'long-quality-high.webm')
  await upload(page, 'Media B', 'split-a.mp4')
  await expect(page.getByText('Complete', { exact: true }).first()).toBeVisible({ timeout: 60_000 })
  await page.locator('[data-timeline-panel]').focus()
  const video = page.locator('video[data-track="a"]').first()
  await video.evaluate((element: HTMLVideoElement) => {
    const observe: VideoFrameRequestCallback = (_time, frame) => {
      element.dataset.presentedTime = String(frame.mediaTime)
      if (element.isConnected) element.requestVideoFrameCallback(observe)
    }
    element.requestVideoFrameCallback(observe)
  })
  const times = [await playbackTime(page)]
  for (let frame = 1; frame < 96; frame++) {
    await page.keyboard.press('PageDown')
    times.push(await playbackTime(page))
    if (frame <= 5) {
      // The WebM fixture stores its picture timestamps to millisecond precision.
      const expected = [0.042, 0.083, 0.125, 0.167, 0.208][frame - 1]
      await expect
        .poll(async () => Number(await video.getAttribute('data-presented-time')))
        .toBeCloseTo(expected, 3)
    }
  }
  expect(times.map((time) => Math.round(time * 24))).toEqual(
    Array.from({ length: 96 }, (_, i) => i),
  )
  expect(times[1]).toBeCloseTo(1 / 24, 8)
  expect(times.at(-1)).toBeCloseTo(95 / 24, 8)
  expect([...new Set(times.map((time) => Math.floor(time * 10)))]).toEqual(
    Array.from({ length: 40 }, (_, i) => i),
  )
})

test('旧プロジェクトの素材を再指定しても秒単位のクリップ範囲を保持する', async ({ page }) => {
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
  await expect(input).toHaveCount(0)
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
})
