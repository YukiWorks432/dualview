import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useMediaStore as media } from '../stores/mediaStore'
import {
  clearAllFilmstripCache,
  clearFilmstripCache,
  extractFilmstrip,
  getCachedFilmstrip,
} from './filmstripExtractor'

class TestVideo extends EventTarget {
  src = ''
  currentTime = 0
  load = vi.fn<() => void>()
  removeAttribute(name: string) {
    if (name === 'src') this.src = ''
  }
  metadata() {
    this.dispatchEvent(new Event('loadedmetadata'))
  }
  presented: (() => void) | null = null
  requestVideoFrameCallback(callback: () => void) {
    this.presented = callback
    return 1
  }
  cancelVideoFrameCallback() {
    this.presented = null
  }
  present() {
    const callback = this.presented
    this.presented = null
    callback?.()
  }
  frame() {
    this.dispatchEvent(new Event('seeked'))
  }
  fail() {
    this.dispatchEvent(new Event('error'))
  }
}
let videos: TestVideo[] = []
let id = 0
const idle = new Map<number, () => void>()
const drawImage = vi.fn<CanvasRenderingContext2D['drawImage']>()
const file = () => new File(['video'], 'clip.webm', { type: 'video/webm' })

beforeEach(() => {
  clearAllFilmstripCache()
  videos = []
  idle.clear()
  drawImage.mockClear()
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.stubGlobal('window', {
    requestIdleCallback: (callback: () => void) => {
      idle.set(++id, callback)
      return id
    },
    cancelIdleCallback: (id: number) => idle.delete(id),
  })
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag === 'video') {
        const video = new TestVideo()
        videos.push(video)
        return video
      }
      return {
        getContext: () => ({ drawImage }),
        toDataURL: () => 'data:image/jpeg;frame',
      }
    },
  })
})
afterEach(() => {
  clearAllFilmstripCache()
  media.getState().clearFiles()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

function finish(video: TestVideo) {
  video.metadata()
  video.frame()
  for (const [key, callback] of [...idle]) {
    idle.delete(key)
    callback()
  }
}

describe('4K AVCの動画要素への切り替え', () => {
  beforeEach(() => {
    vi.stubGlobal('VideoDecoder', class {})
    vi.doMock('mediabunny', () => ({
      ALL_FORMATS: [],
      BlobSource: class {},
      Input: class {
        async getPrimaryVideoTrack() {
          return { getCodec: async () => 'avc' }
        }
        dispose() {}
      },
      VideoSampleSink: class {
        samplesAtTimestamps() {
          throw new Error('Decoder unavailable')
        }
      },
    }))
  })

  afterEach(() => {
    vi.doUnmock('mediabunny')
  })

  async function startFallback() {
    const result = extractFilmstrip('movie', 'blob:movie', 60, { maxFrames: 1 }, file())
    const video = videos[0]
    Object.assign(video, { videoWidth: 3840, videoHeight: 2160 })
    video.currentTime = -1
    video.metadata()
    await vi.waitFor(() => expect(video.currentTime).toBe(0))
    return { video, result }
  }

  it.each(['seek', 'presentation'])('%s が先でも両方が揃ってから1枚だけ記録する', async (first) => {
    const { video, result } = await startFallback()
    const seek = () => video.frame()
    const present = () => video.present()
    const [early, late] = first === 'seek' ? [seek, present] : [present, seek]
    early()
    expect(drawImage).not.toHaveBeenCalled()
    late()
    expect(drawImage).toHaveBeenCalledTimes(1)
    for (const callback of idle.values()) callback()
    expect((await result)?.frames.map(({ time }) => time)).toEqual([0])
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['cancel', 'timeout'])('表示待ちが %s で終了した後の通知は破棄する', async (end) => {
    const { video, result } = await startFallback()
    video.frame()
    const late = video.presented
    expect(late).toBeTypeOf('function')
    if (end === 'cancel') clearFilmstripCache('movie')
    else await vi.advanceTimersByTimeAsync(30_000)
    expect(await result).toBeNull()
    expect(video.presented).toBeNull()
    late?.()
    expect(drawImage).not.toHaveBeenCalled()
    expect(getCachedFilmstrip('movie')).toBeNull()
  })
})

describe('shared filmstrip lifetimes', () => {
  it('yields to a preview seek but captures even when the preview keeps seeking', async () => {
    vi.stubEnv('VITE_FILMSTRIP_SEEK_YIELD', '1')
    const preview = { seeking: true }
    Object.assign(document, { querySelectorAll: () => [preview] })
    const result = extractFilmstrip('movie', 'blob:movie', 2)
    const video = videos[0]
    video.currentTime = -1
    video.metadata()
    await vi.advanceTimersByTimeAsync(32)
    expect(video.currentTime).toBe(-1)
    preview.seeking = false
    await vi.advanceTimersByTimeAsync(16)
    expect(video.currentTime).toBe(0)
    video.frame()

    preview.seeking = true
    for (const [key, callback] of idle) {
      idle.delete(key)
      callback()
    }
    await vi.advanceTimersByTimeAsync(32)
    expect(video.currentTime).toBe(0)
    await vi.advanceTimersByTimeAsync(144)
    expect(video.currentTime).toBe(1)
    video.frame()
    for (const [key, callback] of idle) {
      idle.delete(key)
      callback()
    }
    expect((await result)?.frames.map(({ time }) => time)).toEqual([0, 1])
  })
  it('gives the next source its own extraction time and skips a cancelled waiting source', async () => {
    const first = extractFilmstrip('a', 'blob:a', 1)
    const removed = extractFilmstrip('b', 'blob:b', 1)
    const next = extractFilmstrip('c', 'blob:c', 1)
    clearFilmstripCache('b')
    expect(await removed).toBeNull()
    await vi.advanceTimersByTimeAsync(29_000)
    expect(videos.map((video) => video.src)).toEqual(['blob:a'])

    finish(videos[0])
    expect((await first)?.frames).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(videos.map((video) => video.src)).toEqual(['', 'blob:c'])
    finish(videos[1])
    expect((await next)?.frames).toHaveLength(1)
    expect(getCachedFilmstrip('b')).toBeNull()
  })

  it('joins pending work and reuses identical completed media and settings', async () => {
    const source = file()
    const first = extractFilmstrip('a', 'blob:a', 1, { maxFrames: 60 }, source)
    const second = extractFilmstrip(
      'a',
      'blob:a',
      1,
      { maxFrames: 60, frameInterval: undefined },
      source,
    )
    expect(videos).toHaveLength(1)
    expect(second).toBe(first)
    finish(videos[0])
    const result = await first
    expect(result?.frames).toHaveLength(1)
    expect(await second).toBe(result)
    expect(await extractFilmstrip('a', 'blob:a', 1, { maxFrames: 60 }, source)).toBe(result)
    expect(videos).toHaveLength(1)
    expect(videos[0].src).toBe('')
    expect(videos[0].load).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['file', 'url', 'duration', 'settings'])(
    'does not reuse a completed result after its %s changes',
    async (change) => {
      const source = file()
      const first = extractFilmstrip('a', 'blob:a', 1, {}, source)
      finish(videos[0])
      await first
      const second = extractFilmstrip(
        'a',
        change === 'url' ? 'blob:b' : 'blob:a',
        change === 'duration' ? 0.5 : 1,
        change === 'settings' ? { thumbnailWidth: 120 } : {},
        change === 'file' ? file() : source,
      )
      expect(videos).toHaveLength(2)
      finish(videos[1])
      expect(await second).not.toBe(await first)
    },
  )

  it('settles failed work once, and a deliberate invalidation permits retry', async () => {
    const first = extractFilmstrip('a', 'blob:a', 1)
    videos[0].fail()
    expect(await first).toBeNull()
    expect(await extractFilmstrip('a', 'blob:a', 1)).toBeNull()
    expect(videos).toHaveLength(1)
    clearFilmstripCache('a')
    const retry = extractFilmstrip('a', 'blob:a', 1)
    finish(videos[1])
    expect((await retry)?.frames).toHaveLength(1)
  })

  it.each(['remove', 'clear', 'replace'])(
    'cancels a pending extraction on library %s and cannot repopulate the cache',
    async (boundary) => {
      const source = file()
      media.setState({
        files: [
          {
            id: 'a',
            name: source.name,
            type: 'video',
            file: source,
            url: 'blob:a',
            status: 'ready',
          },
        ],
      })
      const pending = extractFilmstrip('a', 'blob:a', 1, {}, source)
      videos[0].metadata()
      videos[0].frame()
      const staleCallback = [...idle.values()][0]
      if (boundary === 'remove') media.getState().removeFile('a')
      if (boundary === 'clear') media.getState().clearFiles()
      if (boundary === 'replace')
        media.setState({ files: [{ ...media.getState().files[0], file: file(), url: 'blob:b' }] })
      expect(await pending).toBeNull()
      staleCallback()
      expect(getCachedFilmstrip('a')).toBeNull()
      expect(videos[0].src).toBe('')
      expect(videos[0].load).toHaveBeenCalledOnce()
      expect(idle.size).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it('releases all completed variants when a media item is deleted', async () => {
    for (const thumbnailWidth of [80, 120]) {
      const pending = extractFilmstrip('a', 'blob:a', 1, { thumbnailWidth })
      finish(videos.at(-1)!)
      await pending
    }
    expect(getCachedFilmstrip('a')).not.toBeNull()
    clearFilmstripCache('a')
    expect(getCachedFilmstrip('a')).toBeNull()
    const repeated = extractFilmstrip('a', 'blob:a', 1)
    expect(videos).toHaveLength(3)
    finish(videos[2])
    await repeated
  })

  it('bounds retained completed results while keeping the most recently reused result', async () => {
    for (let index = 0; index < 50; index++) {
      const pending = extractFilmstrip(String(index), `blob:${index}`, 1)
      finish(videos.at(-1)!)
      await pending
    }
    await extractFilmstrip('0', 'blob:0', 1)
    const newest = extractFilmstrip('50', 'blob:50', 1)
    finish(videos.at(-1)!)
    await newest
    expect(getCachedFilmstrip('0')).not.toBeNull()
    expect(getCachedFilmstrip('1')).toBeNull()
    expect(getCachedFilmstrip('50')).not.toBeNull()
  })

  it('settles a stalled decoder at timeout and releases it', async () => {
    const pending = extractFilmstrip('a', 'blob:a', 1)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(await pending).toBeNull()
    expect(videos[0].src).toBe('')
    expect(videos[0].load).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })
})
