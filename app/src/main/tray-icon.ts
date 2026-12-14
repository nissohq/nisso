import zlib from 'node:zlib'

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

/** Minimal RGBA (8-bit, colour type 6) PNG encoder. */
export function encodePng(width: number, height: number, rgba: Buffer): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

// The Nisso logo (build/icon.png, 1024 grid centred on 512,512): three thick round-capped arcs on a ring
// (purple top left, blue bottom left, green bottom right) and a dot where the fourth arc would be.
const RING = 248
const HALF_STROKE = 66
const ARC_HALF_SPAN = 22.8 // degrees of the ring's centre line each side of an arc's middle
const ARC_MIDDLES = [225, 135, 45] // degrees, y down: top left, bottom left, bottom right
const DOT = { x: 176, y: -176, r: 77 } // relative to the centre: top right, on the ring
const EXTENT = 340 // half-size of the grid area fitted to the image (logo reaches 326)
const SAMPLES = 8 // per axis, per pixel

function inArc(x: number, y: number, middle: number): boolean {
  const r = Math.hypot(x, y)
  let d = Math.abs((((Math.atan2(y, x) * 180) / Math.PI - middle) % 360 + 540) % 360 - 180)
  if (d <= ARC_HALF_SPAN) return Math.abs(r - RING) <= HALF_STROKE
  // Past the ends: the round caps.
  d = ARC_HALF_SPAN
  for (const sign of [-1, 1]) {
    const a = ((middle + sign * d) * Math.PI) / 180
    if (Math.hypot(x - RING * Math.cos(a), y - RING * Math.sin(a)) <= HALF_STROKE) return true
  }
  return false
}

function inLogo(x: number, y: number): boolean {
  if (Math.hypot(x - DOT.x, y - DOT.y) <= DOT.r) return true
  return ARC_MIDDLES.some((m) => inArc(x, y, m))
}

/** Black-on-transparent RGBA pixels of the logo (arcs and dot, no square) for a template image. */
export function trayGlyph(size: number): Buffer {
  const px = Buffer.alloc(size * size * 4)
  const k = (2 * EXTENT) / size // grid units per pixel
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let hit = 0
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const gx = (x + (sx + 0.5) / SAMPLES - size / 2) * k
          const gy = (y + (sy + 0.5) / SAMPLES - size / 2) * k
          if (inLogo(gx, gy)) hit++
        }
      }
      px[(y * size + x) * 4 + 3] = Math.round((hit * 255) / (SAMPLES * SAMPLES))
    }
  }
  return px
}

/** PNG buffers for the 1x and 2x tray template image. */
export function trayPngs(): { x1: Buffer; x2: Buffer } {
  return { x1: encodePng(16, 16, trayGlyph(16)), x2: encodePng(32, 32, trayGlyph(32)) }
}
