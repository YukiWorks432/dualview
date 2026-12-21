/*!
 * Color comparison adapted from pixelmatch 8.0.0 (index.js).
 *
 * ISC License
 *
 * Copyright (c) 2025, Mapbox
 *
 * Permission to use, copy, modify, and/or distribute this software for any purpose
 * with or without fee is hereby granted, provided that the above copyright notice
 * and this permission notice appear in all copies.
 *
 * THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
 * REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
 * FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
 * INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
 * OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
 * TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
 * THIS SOFTWARE.
 */

import type { TimelineDiffHistogram } from './timelineDiff'

export function calculateTimelineDiffHistogram(
  a: Uint8Array | Uint8ClampedArray,
  b: Uint8Array | Uint8ClampedArray,
  bothOpaque: boolean,
): TimelineDiffHistogram {
  const pixelCount = a.length / 4
  const counts = new Uint32Array(102)
  const a32 = new Uint32Array(a.buffer, a.byteOffset, pixelCount)
  const b32 = new Uint32Array(b.buffer, b.byteOffset, pixelCount)
  for (let pixel = 0; pixel < pixelCount; pixel++) {
    if (a32[pixel] === b32[pixel]) continue
    counts[timelineDiffPixelBucket(a, b, pixel, bothOpaque)]++
  }
  return { counts, pixelCount }
}

export function timelineDiffPixelBucket(
  a: Uint8Array | Uint8ClampedArray,
  b: Uint8Array | Uint8ClampedArray,
  pixel: number,
  bothOpaque: boolean,
): number {
  const offset = pixel * 4
  const alphaA = a[offset + 3]
  const alphaB = b[offset + 3]
  const bucket =
    alphaA === 255 && alphaB === 255
      ? opaqueBucket(
          a[offset],
          a[offset + 1],
          a[offset + 2],
          b[offset],
          b[offset + 1],
          b[offset + 2],
        )
      : transparentBucket(
          a[offset],
          a[offset + 1],
          a[offset + 2],
          alphaA,
          b[offset],
          b[offset + 1],
          b[offset + 2],
          alphaB,
          pixel,
        )
  const alphaBucket = bothOpaque ? 0 : ALPHA_BUCKETS[Math.abs(alphaA - alphaB)]
  return Math.max(bucket, alphaBucket)
}

const ALPHA_BUCKETS = Uint8Array.from({ length: 256 }, (_, delta) => Math.ceil((delta * 100) / 255))

// sRGB [0..255] -> linear [0..1] lookup table (padded with a 257th entry for interpolation)
const LIN = new Float64Array(257)
for (let i = 0; i < 256; i++) {
  const c = i / 255
  LIN[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}
LIN[256] = LIN[255]

// premultiplied LMS matrix contributions for opaque sRGB byte values
const L_R = new Float64Array(256)
const L_G = new Float64Array(256)
const L_B = new Float64Array(256)
const M_R = new Float64Array(256)
const M_G = new Float64Array(256)
const M_B = new Float64Array(256)
const S_R = new Float64Array(256)
const S_G = new Float64Array(256)
const S_B = new Float64Array(256)
for (let i = 0; i < 256; i++) {
  const lr = LIN[i]
  L_R[i] = 0.4122214708 * lr
  M_R[i] = 0.2119034982 * lr
  S_R[i] = 0.0883024619 * lr
  L_G[i] = 0.5363325363 * lr
  M_G[i] = 0.6806995451 * lr
  S_G[i] = 0.2817188376 * lr
  L_B[i] = 0.0514459929 * lr
  M_B[i] = 0.1073969566 * lr
  S_B[i] = 0.6299787005 * lr
}

// sRGB->linear for a fractional [0..255] channel value via linear interpolation of LIN
function linLUT(x: number) {
  const i = x | 0
  return LIN[i] + (LIN[i + 1] - LIN[i]) * (x - i)
}

// cube root over [0..1] via lookup table with linear interpolation
const CBRT_N = 4096
const CBRT = new Float64Array(CBRT_N + 2)
for (let i = 0; i <= CBRT_N + 1; i++) CBRT[i] = Math.cbrt(i / CBRT_N)
const CBRT_EXACT = 8
function cbrtLUT(x: number) {
  const t = x * CBRT_N
  const i = t | 0
  // cbrt curves hardest right above zero, where linear interpolation between samples is off by
  // up to 50%; that lands on near-black pixels, whose differences it then wildly over-weights
  if (i < CBRT_EXACT) return Math.cbrt(x)
  return CBRT[i] + (CBRT[i + 1] - CBRT[i]) * (t - i)
}

// direct-mapped cache for opaque RGB -> cube-rooted LMS values and toe-corrected OKLab lightness
const OKLAB_CACHE_BITS = 12
const OKLAB_CACHE_SHIFT = 32 - OKLAB_CACHE_BITS
const OKLAB_CACHE_SIZE = 1 << OKLAB_CACHE_BITS
const OKLAB_CACHE_KEYS = new Uint32Array(OKLAB_CACHE_SIZE)
const OKLAB_CACHE_VALUES = new Float64Array(OKLAB_CACHE_SIZE * 4)

const TOE_K1 = 0.206
const TOE_K2 = 0.03
const TOE_K3 = (1 + TOE_K1) / (1 + TOE_K2)

function opaqueBucket(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number) {
  const key1 = (r1 << 16) | (g1 << 8) | b1
  const slot1 = Math.imul(key1, 0x9e3779b1) >>> OKLAB_CACHE_SHIFT
  const stored1 = key1 + 1
  const offset1 = slot1 * 4
  let l1, m1, s1, lr1
  if (OKLAB_CACHE_KEYS[slot1] === stored1) {
    l1 = OKLAB_CACHE_VALUES[offset1]
    m1 = OKLAB_CACHE_VALUES[offset1 + 1]
    s1 = OKLAB_CACHE_VALUES[offset1 + 2]
    lr1 = OKLAB_CACHE_VALUES[offset1 + 3]
  } else {
    l1 = cbrtLUT(L_R[r1] + L_G[g1] + L_B[b1])
    m1 = cbrtLUT(M_R[r1] + M_G[g1] + M_B[b1])
    s1 = cbrtLUT(S_R[r1] + S_G[g1] + S_B[b1])
    lr1 = lightness(l1, m1, s1)
    OKLAB_CACHE_KEYS[slot1] = stored1
    OKLAB_CACHE_VALUES[offset1] = l1
    OKLAB_CACHE_VALUES[offset1 + 1] = m1
    OKLAB_CACHE_VALUES[offset1 + 2] = s1
    OKLAB_CACHE_VALUES[offset1 + 3] = lr1
  }

  const key2 = (r2 << 16) | (g2 << 8) | b2
  const slot2 = Math.imul(key2, 0x9e3779b1) >>> OKLAB_CACHE_SHIFT
  const stored2 = key2 + 1
  const offset2 = slot2 * 4
  let l2, m2, s2, lr2
  if (OKLAB_CACHE_KEYS[slot2] === stored2) {
    l2 = OKLAB_CACHE_VALUES[offset2]
    m2 = OKLAB_CACHE_VALUES[offset2 + 1]
    s2 = OKLAB_CACHE_VALUES[offset2 + 2]
    lr2 = OKLAB_CACHE_VALUES[offset2 + 3]
  } else {
    l2 = cbrtLUT(L_R[r2] + L_G[g2] + L_B[b2])
    m2 = cbrtLUT(M_R[r2] + M_G[g2] + M_B[b2])
    s2 = cbrtLUT(S_R[r2] + S_G[g2] + S_B[b2])
    lr2 = lightness(l2, m2, s2)
    OKLAB_CACHE_KEYS[slot2] = stored2
    OKLAB_CACHE_VALUES[offset2] = l2
    OKLAB_CACHE_VALUES[offset2 + 1] = m2
    OKLAB_CACHE_VALUES[offset2 + 2] = s2
    OKLAB_CACHE_VALUES[offset2 + 3] = lr2
  }

  return matchingBucket(lr1 - lr2, l1 - l2, m1 - m2, s1 - s2)
}

function transparentBucket(
  r1: number,
  g1: number,
  b1: number,
  a1: number,
  r2: number,
  g2: number,
  b2: number,
  a2: number,
  pixel: number,
) {
  const hash = Math.imul(pixel, 0x9e3779b1)
  const rb = 48 + 159 * (hash >>> 31)
  const gb = 48 + 159 * ((hash >>> 30) & 1)
  const bb = 48 + 159 * ((hash >>> 29) & 1)
  // blended channel values are fractional, so interpolate the sRGB->linear LUT
  r1 = (r1 * a1 + rb * (255 - a1)) / 255
  g1 = (g1 * a1 + gb * (255 - a1)) / 255
  b1 = (b1 * a1 + bb * (255 - a1)) / 255
  r2 = (r2 * a2 + rb * (255 - a2)) / 255
  g2 = (g2 * a2 + gb * (255 - a2)) / 255
  b2 = (b2 * a2 + bb * (255 - a2)) / 255
  const lr1 = linLUT(r1),
    lg1 = linLUT(g1),
    lb1 = linLUT(b1)
  const lr2 = linLUT(r2),
    lg2 = linLUT(g2),
    lb2 = linLUT(b2)

  const l1 = cbrtLUT(0.4122214708 * lr1 + 0.5363325363 * lg1 + 0.0514459929 * lb1)
  const m1 = cbrtLUT(0.2119034982 * lr1 + 0.6806995451 * lg1 + 0.1073969566 * lb1)
  const s1 = cbrtLUT(0.0883024619 * lr1 + 0.2817188376 * lg1 + 0.6299787005 * lb1)
  const l2 = cbrtLUT(0.4122214708 * lr2 + 0.5363325363 * lg2 + 0.0514459929 * lb2)
  const m2 = cbrtLUT(0.2119034982 * lr2 + 0.6806995451 * lg2 + 0.1073969566 * lb2)
  const s2 = cbrtLUT(0.0883024619 * lr2 + 0.2817188376 * lg2 + 0.6299787005 * lb2)
  const Lr1 = lightness(l1, m1, s1)
  const Lr2 = lightness(l2, m2, s2)

  return matchingBucket(Lr1 - Lr2, l1 - l2, m1 - m2, s1 - s2)
}

function matchingBucket(dLr: number, dl: number, dm: number, ds: number) {
  const lightnessDelta = Math.abs(dLr)
  const da = 1.9779984951 * dl - 2.428592205 * dm + 0.4505937099 * ds
  const db = 0.0259040371 * dl + 0.7827717662 * dm - 0.808675766 * ds
  const chromaSquared = da * da + db * db
  // Estimate the bucket, then preserve pixelmatch's exact test at the boundary.
  let bucket = Math.min(101, Math.ceil((lightnessDelta + Math.sqrt(chromaSquared)) * 100))
  while (bucket > 0 && matches(bucket - 1, lightnessDelta, chromaSquared)) bucket--
  while (bucket <= 100 && !matches(bucket, lightnessDelta, chromaSquared)) bucket++
  return bucket
}

function matches(step: number, lightnessDelta: number, chromaSquared: number) {
  const rest = step / 100 - lightnessDelta
  return rest >= 0 && chromaSquared <= rest * rest
}

function lightness(l: number, m: number, s: number) {
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s
  const x = TOE_K3 * L - TOE_K1
  return 0.5 * (x + Math.sqrt(x * x + 4 * TOE_K2 * TOE_K3 * L))
}
