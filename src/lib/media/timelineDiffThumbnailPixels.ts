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
  const maskPixels = new Uint32Array(mask.data.buffer)
  const aPixels = new Uint32Array(a.buffer, a.byteOffset, width * height)
  const bPixels = new Uint32Array(b.buffer, b.byteOffset, width * height)
  const threshold = Math.round(colorThreshold * 100)
  for (let y = 0; y < h; y++) {
    const top = Math.floor((y * height) / h)
    const bottom = Math.floor(((y + 1) * height) / h)
    for (let x = 0; x < w; x++) {
      const start = Math.floor((x * width) / w)
      const end = Math.floor(((x + 1) * width) / w)
      const count = (end - start) * (bottom - top)
      let redA = 0
      let greenA = 0
      let blueA = 0
      let alphaA = 0
      let redB = 0
      let greenB = 0
      let blueB = 0
      let alphaB = 0
      let changed = false
      for (let row = top; row < bottom; row++) {
        for (let pixel = row * width + start; pixel < row * width + end; pixel++) {
          const offset = pixel * 4
          const opacityA = a[offset + 3]
          const opacityB = b[offset + 3]
          redA += a[offset] * opacityA
          greenA += a[offset + 1] * opacityA
          blueA += a[offset + 2] * opacityA
          alphaA += opacityA
          redB += b[offset] * opacityB
          greenB += b[offset + 1] * opacityB
          blueB += b[offset + 2] * opacityB
          alphaB += opacityB
          // 細い差分が縮小で消えないよう、縮小領域のどこかに差分があれば残す。
          if (!changed && aPixels[pixel] !== bPixels[pixel]) {
            changed = timelineDiffPixelBucket(a, b, pixel, opaque) > threshold
          }
        }
      }
      const target = y * w + x
      const offset = target * 4
      left.data[offset] = redA / (alphaA || 1)
      left.data[offset + 1] = greenA / (alphaA || 1)
      left.data[offset + 2] = blueA / (alphaA || 1)
      left.data[offset + 3] = alphaA / count
      right.data[offset] = redB / (alphaB || 1)
      right.data[offset + 1] = greenB / (alphaB || 1)
      right.data[offset + 2] = blueB / (alphaB || 1)
      right.data[offset + 3] = alphaB / count
      maskPixels[target] = changed ? 0xffffffff : 0xff000000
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
    return { sampleTime, images: await Promise.all([encode(a), encode(b), encode(mask)]) }
  } catch {
    // 画像の失敗で時刻や解析結果を無効にしない。
    return null
  }
}
