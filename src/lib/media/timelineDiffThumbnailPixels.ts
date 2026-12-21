import { timelineDiffPixelBucket } from './timelineDiffHistogram'
import type { TimelineDiffThumbnail } from './timelineDiffThumbnails'

export function sampleTimelineDiffThumbnail(
  a: Uint8ClampedArray,
  b: Uint8ClampedArray,
  { width, height }: { width: number; height: number },
  colorThreshold: number,
  opaque: boolean,
): [ImageData, ImageData, ImageData] {
  const scale = Math.min(1, 160 / Math.max(width, height))
  const w = Math.max(1, Math.round(width * scale))
  const h = Math.max(1, Math.round(height * scale))
  const left = new ImageData(w, h)
  const right = new ImageData(w, h)
  const mask = new ImageData(w, h)
  const leftPixels = new Uint32Array(left.data.buffer)
  const rightPixels = new Uint32Array(right.data.buffer)
  const maskPixels = new Uint32Array(mask.data.buffer)
  const aPixels = new Uint32Array(a.buffer, a.byteOffset, width * height)
  const bPixels = new Uint32Array(b.buffer, b.byteOffset, width * height)
  const threshold = Math.round(colorThreshold * 100)
  for (let y = 0; y < h; y++) {
    const row = Math.floor(((y + 0.5) * height) / h) * width
    for (let x = 0; x < w; x++) {
      const pixel = row + Math.floor(((x + 0.5) * width) / w)
      const target = y * w + x
      leftPixels[target] = aPixels[pixel]
      rightPixels[target] = bPixels[pixel]
      maskPixels[target] =
        aPixels[pixel] !== bPixels[pixel] &&
        timelineDiffPixelBucket(a, b, pixel, opaque) > threshold
          ? 0xffffffff
          : 0xff000000
    }
  }
  return [left, right, mask]
}

export async function encodeTimelineDiffThumbnail(
  sampleTime: number,
  [a, b, mask]: ReturnType<typeof sampleTimelineDiffThumbnail>,
): Promise<TimelineDiffThumbnail | null> {
  try {
    const canvas = new OffscreenCanvas(a.width, a.height)
    const context = canvas.getContext('2d')
    if (!context) return null
    const encode = async (image: ImageData) => {
      context.putImageData(image, 0, 0)
      return canvas.convertToBlob({ type: 'image/webp', quality: 0.75 })
    }
    return { sampleTime, images: [await encode(a), await encode(b), await encode(mask)] }
  } catch {
    // 画像の失敗で時刻や解析結果を無効にしない。
    return null
  }
}
