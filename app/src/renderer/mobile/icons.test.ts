// @vitest-environment node
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { describe, expect, it } from 'vitest'

/** iOS fills transparent apple-touch/PWA icon pixels with black: the icons must be opaque. They are a
 * full-bleed ink tile. */
const GROUND = [21, 23, 29]
const near = (px: number[], want: number[]) => px.every((v, i) => Math.abs(v - want[i]) <= 6)
function chunks(buf: Buffer): { type: string; data: Buffer }[] {
  const out: { type: string; data: Buffer }[] = []
  let i = 8
  while (i < buf.length) {
    const len = buf.readUInt32BE(i)
    out.push({ type: buf.toString('ascii', i + 4, i + 8), data: buf.subarray(i + 8, i + 8 + len) })
    i += 12 + len
  }
  return out
}

describe('mobile icons', () => {
  for (const size of [180, 192, 512]) {
    it(`icon-${size} is ${size}px, opaque (no alpha channel, no tRNS) and has corners in the ground colour`, () => {
      const buf = fs.readFileSync(path.join(__dirname, 'icons', `icon-${size}.png`))
      const cs = chunks(buf)
      const ihdr = cs.find((c) => c.type === 'IHDR')!.data
      expect(ihdr.readUInt32BE(0)).toBe(size)
      expect(ihdr.readUInt32BE(4)).toBe(size)
      const bitDepth = ihdr[8]
      const colorType = ihdr[9]
      expect(bitDepth).toBe(8)
      expect(colorType).toBe(2) // truecolour, no alpha
      expect(cs.some((c) => c.type === 'tRNS')).toBe(false)
      // First piper of the first row (filter byte, then RGB) is the ground colour.
      const raw = zlib.inflateSync(Buffer.concat(cs.filter((c) => c.type === 'IDAT').map((c) => c.data)))
      expect(near([...raw.subarray(1, 4)], GROUND)).toBe(true)
    })
  }

  it('icon-512-maskable is 512px, opaque, and its outer 10% band is the ground colour', () => {
    const cs = chunks(fs.readFileSync(path.join(__dirname, 'icons', 'icon-512-maskable.png')))
    const ihdr = cs.find((c) => c.type === 'IHDR')!.data
    expect([ihdr.readUInt32BE(0), ihdr.readUInt32BE(4), ihdr[8], ihdr[9]]).toEqual([512, 512, 8, 2])
    expect(cs.some((c) => c.type === 'tRNS')).toBe(false)
    const raw = zlib.inflateSync(Buffer.concat(cs.filter((c) => c.type === 'IDAT').map((c) => c.data)))
    const stride = 512 * 3 + 1
    const band = Math.floor(512 * 0.1)
    for (let y = 0; y < 512; y++) {
      expect(raw[y * stride]).toBe(0) // filter None: the bytes are the pixels
      for (let x = 0; x < 512; x++) {
        if (y >= band && y < 512 - band && x >= band && x < 512 - band) continue
        const o = y * stride + 1 + x * 3
        if (!near([raw[o], raw[o + 1], raw[o + 2]], GROUND)) throw new Error(`piper ${x},${y} is not the ground colour`)
      }
    }
    // ...and the mark is there.
    const m = 170 * stride + 1 + 160 * 3 // on its upper-left slice
    expect(near([raw[m], raw[m + 1], raw[m + 2]], GROUND)).toBe(false)
  })
})
