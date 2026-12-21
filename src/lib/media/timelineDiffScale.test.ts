import { Buffer } from 'node:buffer'

import { expect, it } from 'vitest'

import { isSupportedHevcScaleDepth } from './timelineDiffScale'

it('limits UHD HEVC scaling to decoder configurations with 8-bit or 10-bit samples', () => {
  // x265で生成した8bit・10bit MP4の hvcC 固定長ヘッダー。
  const main = new Uint8Array(Buffer.from('01016000000090000000000096f000fcfdf8f800000f04', 'hex'))
  const main10 = Buffer.from('01022000000090000000000096f000fcfdfafa00000f04', 'hex')
  const main12 = Buffer.from(main10)
  main12[17] = main12[18] = 0xfc

  expect(isSupportedHevcScaleDepth(main.buffer)).toBe(true)
  expect(isSupportedHevcScaleDepth(Uint8Array.of(0, ...main10).subarray(1))).toBe(true)
  expect(isSupportedHevcScaleDepth(main12)).toBe(false)
  expect(isSupportedHevcScaleDepth(main10.subarray(0, 18))).toBe(false)
  expect(isSupportedHevcScaleDepth()).toBe(false)
})
