import { chromium, expect } from '@playwright/test'
import { preview } from 'vite'

const [fileA, fileB, ...builds] = process.argv.slice(2)
const repeats = Number(process.env.PLAYBACK_RENDER_REPEATS ?? 1)
if (!fileA || !fileB || !builds.length || !Number.isInteger(repeats) || repeats < 1) {
  throw new Error('Usage: node e2e/diagnostics/playback-rendering.mjs A B DIST [DIST...]')
}

async function runTrial(browser, outDir, mode) {
  const server = await preview({
    build: { outDir },
    preview: { host: '127.0.0.1', port: 4180, strictPort: true, open: false },
  })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  try {
    await page.goto(server.resolvedUrls.local[0])
    await page.getByRole('button', { name: 'Hide filmstrip' }).click()
    for (const [label, file] of [
      ['Media A', fileA],
      ['Media B', fileB],
    ]) {
      const chooser = page.waitForEvent('filechooser')
      await page.getByText(label, { exact: true }).last().click()
      await (await chooser).setFiles(file)
    }

    // Keep analysis and filmstrip extraction out of the playback sample.
    const cancel = page.getByTitle('Cancel A/B analysis', { exact: true })
    await cancel.click({ timeout: 30_000 })
    await expect(cancel).toBeHidden({ timeout: 30_000 })
    const modeTab = page.getByRole('tab', { name: `${mode} comparison mode`, exact: true })
    await modeTab.click()
    await expect(modeTab).toHaveAttribute('aria-selected', 'true')
    // Mode selection and imports both schedule IndexedDB auto-saves.
    await expect(page.getByText('Saved locally', { exact: true })).toBeVisible({
      timeout: 30_000,
    })
    await expect(page.locator('video[data-track]')).toHaveCount(2)
    await page.waitForFunction(() => {
      const videos = Array.from(document.querySelectorAll('video[data-track]'))
      return videos.length === 2 && videos.every((video) => video.readyState >= 2 && !video.seeking)
    })

    const counted = await page.evaluate(() => !!window.__dualviewRenderCounts?.App)
    if (!counted) throw new Error('Build must set VITE_PLAYBACK_RENDER_DIAGNOSTIC=1')
    if (
      !(await page.evaluate(() => PerformanceObserver.supportedEntryTypes.includes('longtask')))
    ) {
      throw new Error('Chromium longtask timing is unavailable')
    }

    await page.evaluate(() => {
      window.playbackSample = new Promise((resolve, reject) => {
        const deadline = setTimeout(
          () => reject(new Error('Playback sample did not finish')),
          20_000,
        )
        function start(event) {
          if (!event.detail.isPlaying) return
          window.removeEventListener('playback-update', start)
          const begin = performance.now()
          const renders = { ...window.__dualviewRenderCounts }
          const videos = Array.from(document.querySelectorAll('video[data-track]'))
          const dropped = (video) => video.getVideoPlaybackQuality().droppedVideoFrames
          const initialDropped = videos.map(dropped)
          const intervals = []
          const longTasks = []
          const observer = new PerformanceObserver((list) => longTasks.push(...list.getEntries()))
          observer.observe({ type: 'longtask', buffered: true })
          let previous
          function onFrame(time) {
            if (previous !== undefined) intervals.push(time - previous)
            previous = time
            if (performance.now() - begin < 10_000) {
              requestAnimationFrame(onFrame)
              return
            }
            window.addEventListener('playback-update', validateProgress, { once: true })
            function validateProgress(update) {
              longTasks.push(...observer.takeRecords())
              observer.disconnect()
              const end = performance.now()
              intervals.sort((a, b) => a - b)
              const result = {
                playbackTime: update.detail.time,
                renders: Object.fromEntries(
                  Object.entries(window.__dualviewRenderCounts).map(([name, count]) => [
                    name,
                    count - (renders[name] ?? 0),
                  ]),
                ),
                droppedFrames: videos.map((video, index) => ({
                  track: video.dataset.track,
                  dropped: dropped(video) - initialDropped[index],
                })),
                frameIntervalP95Ms: intervals[Math.ceil(intervals.length * 0.95) - 1],
                longTaskMs: longTasks.reduce(
                  (sum, task) =>
                    sum +
                    Math.max(
                      0,
                      Math.min(end, task.startTime + task.duration) -
                        Math.max(begin, task.startTime),
                    ),
                  0,
                ),
              }
              clearTimeout(deadline)
              resolve(result)
            }
          }
          requestAnimationFrame(onFrame)
        }
        window.addEventListener('playback-update', start)
      })
    })
    const toggle = page.getByTitle('Toggle playback (Space)', { exact: true })
    await toggle.click()
    const playing = await page.evaluate(() => window.playbackSample)
    if (playing.playbackTime < 9.5 || playing.playbackTime > 11) {
      throw new Error(`Expected ten seconds of active playback, got ${playing.playbackTime}`)
    }
    await toggle.click()

    await page.getByTitle('Go to start (Home)', { exact: true }).click()
    // This window spans the 20 clicks, including async redraws that finish between them.
    const before = await page.evaluate(() => ({ ...window.__dualviewRenderCounts }))
    const nextFrame = page.getByTitle('Next frame (→)', { exact: true })
    for (let step = 0; step < 20; step++) await nextFrame.click()
    const stopped = await page.evaluate(
      (start) =>
        Object.fromEntries(
          Object.entries(window.__dualviewRenderCounts).map(([name, count]) => [
            name,
            count - (start[name] ?? 0),
          ]),
        ),
      before,
    )
    return { playing, stopped }
  } finally {
    await page.close()
    await server.close()
  }
}

const browser = await chromium.launch({ args: ['--mute-audio'] })
try {
  const version = browser.version()
  for (let trial = 1; trial <= repeats; trial++) {
    for (const mode of ['Slider', 'Side by Side']) {
      for (const build of builds) {
        const result = await runTrial(browser, build, mode)
        console.log(JSON.stringify({ trial, mode, build, chromium: version, ...result }))
      }
    }
  }
} finally {
  await browser.close()
}
