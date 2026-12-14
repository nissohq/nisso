// @vitest-environment node
import { describe, it, expect } from 'vitest'
import zlib from 'node:zlib'
import { encodePng, trayGlyph, trayPngs } from './tray-icon'

function chunks(png: Buffer): { type: string; data: Buffer }[] {
  const out: { type: string; data: Buffer }[] = []
  let o = 8
  while (o < png.length) {
    const len = png.readUInt32BE(o)
    out.push({ type: png.toString('ascii', o + 4, o + 8), data: png.subarray(o + 8, o + 8 + len) })
    o += 12 + len
  }
  return out
}

describe('tray icon', () => {
  it('encodes a valid RGBA PNG of the requested size', () => {
    const rgba = Buffer.alloc(2 * 3 * 4, 0xff)
    const png = encodePng(2, 3, rgba)
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    const c = chunks(png)
    expect(c.map((x) => x.type)).toEqual(['IHDR', 'IDAT', 'IEND'])
    expect(c[0].data.readUInt32BE(0)).toBe(2)
    expect(c[0].data.readUInt32BE(4)).toBe(3)
    expect(c[0].data[9]).toBe(6) // RGBA
    expect(zlib.inflateSync(c[1].data).length).toBe(3 * (1 + 2 * 4))
    // Every chunk's CRC covers type + data.
    let o = 8
    for (const ch of c) {
      const crc = png.readUInt32BE(o + 8 + ch.data.length)
      expect(crc).toBe(zlib.crc32(png.subarray(o + 4, o + 8 + ch.data.length)))
      o += 12 + ch.data.length
    }
  })

  // The logo's own 1024 grid, centred on (512, 512), fitted so its extent (680 units) spans the image.
  const alphaAt = (size: number, lx: number, ly: number): number => {
    const k = size / 680
    const x = Math.floor((lx - 512) * k + size / 2)
    const y = Math.floor((ly - 512) * k + size / 2)
    return trayGlyph(size)[(y * size + x) * 4 + 3]
  }
  const onRing = (deg: number): [number, number] => [512 + 248 * Math.cos((deg * Math.PI) / 180), 512 + 248 * Math.sin((deg * Math.PI) / 180)]

  it('draws a monochrome logo: only black pixels, anti-aliased edges, some opaque, some transparent', () => {
    for (const size of [16, 32]) {
      const px = trayGlyph(size)
      expect(px.length).toBe(size * size * 4)
      let opaque = 0
      let partial = 0
      for (let i = 0; i < px.length; i += 4) {
        expect([px[i], px[i + 1], px[i + 2]]).toEqual([0, 0, 0])
        if (px[i + 3] === 255) opaque++
        else if (px[i + 3] > 0) partial++
      }
      expect(opaque).toBeGreaterThan(size)
      expect(partial).toBeGreaterThan(size)
      expect(opaque + partial).toBeLessThan((size * size) / 2)
    }
  })

  it('has the three arcs and the dot set, and the centre, corners and the open gaps empty', () => {
    for (const size of [16, 32]) {
      for (const deg of [225, 135, 45]) expect(alphaAt(size, ...onRing(deg))).toBe(255) // purple, blue, green arcs
      expect(alphaAt(size, 688, 336)).toBe(255) // the dot, top right
      expect(alphaAt(size, 512, 512)).toBe(0)
      for (const [x, y] of [[180, 180], [844, 180], [180, 844], [844, 844]]) expect(alphaAt(size, x, y)).toBe(0)
      expect(alphaAt(size, ...onRing(-90))).toBeLessThan(128) // gaps between the arcs
      expect(alphaAt(size, ...onRing(180))).toBeLessThan(128)
      expect(alphaAt(size, ...onRing(90))).toBeLessThan(128)
      expect(alphaAt(size, ...onRing(0))).toBeLessThan(128)
    }
  })

  it('puts the dot top right: the top-right quadrant holds only the dot, less ink than any other quadrant', () => {
    const size = 32
    const px = trayGlyph(size)
    const ink = (x0: number, y0: number) => {
      let n = 0
      for (let y = y0; y < y0 + size / 2; y++) for (let x = x0; x < x0 + size / 2; x++) n += px[(y * size + x) * 4 + 3]
      return n
    }
    const topRight = ink(size / 2, 0)
    expect(topRight).toBeGreaterThan(0)
    expect(topRight).toBeLessThan(ink(0, 0))
    expect(topRight).toBeLessThan(ink(0, size / 2))
  })

  it('makes 1x and 2x PNGs of 16 and 32 px', () => {
    const { x1, x2 } = trayPngs()
    expect(chunks(x1)[0].data.readUInt32BE(0)).toBe(16)
    expect(chunks(x2)[0].data.readUInt32BE(0)).toBe(32)
  })
})
