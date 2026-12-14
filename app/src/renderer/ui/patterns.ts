import type { BackgroundId } from '../lib/background'

/** One path of a pattern; `fill` paths are tinted areas, the others are thin lines. */
export interface Shape {
  d: string
  fill?: boolean
  opacity?: number
}

export interface Pattern {
  /** Strength of the whole drawing over the page background. */
  opacity: number
  draw: (w: number, h: number) => Shape[]
}

const f = (n: number): string => n.toFixed(1)

/** A small seeded generator: the drawing is the same at every start. */
const random = (seed: number) => {
  let n = seed
  return () => {
    n = (n * 16807) % 2147483647
    return n / 2147483647
  }
}

/** 0..1 from grid coordinates, so a cell looks the same whatever the window's size. */
const cell = (x: number, y: number, k: number): number => {
  let n = Math.imul(x + 101, 374761393) ^ Math.imul(y + 211, 668265263) ^ Math.imul(k + 7, 1274126177)
  n = Math.imul(n ^ (n >>> 13), 1274126177)
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296
}

const circle = (x: number, y: number, r: number): string => `M${f(x - r)} ${f(y)}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`

/** The circles' common centre, near the top right corner (where the logo has its dot). */
const centre = (w: number) => ({ x: w - 40, y: 36 })
const dot = (w: number): Shape => ({ d: circle(centre(w).x, centre(w).y, 13), fill: true })
const RING = 58

function rings(w: number, h: number): Shape[] {
  const { x, y } = centre(w)
  const out: Shape[] = [dot(w)]
  for (let r = 46; r < Math.hypot(w, h); r += 46) out.push({ d: circle(x, y, r) })
  return out
}

function ringGrid(w: number, h: number): Shape[] {
  const next = random(17)
  const { x, y } = centre(w)
  const out: Shape[] = [dot(w)]
  for (let r = 30; r < Math.hypot(w, h); r += RING) {
    let d = circle(x, y, r)
    let a = next()
    const end = a + 2 * Math.PI
    while (a < end) {
      d += `M${f(x + r * Math.cos(a))} ${f(y + r * Math.sin(a))}L${f(x + (r + RING) * Math.cos(a))} ${f(y + (r + RING) * Math.sin(a))}`
      a += (80 + next() * 200) / (r + RING / 2)
    }
    out.push({ d })
  }
  return out
}

function ringMosaic(w: number, h: number): Shape[] {
  const next = random(17)
  const { x, y } = centre(w)
  const at = (r: number, a: number) => `${f(x + r * Math.cos(a))} ${f(y + r * Math.sin(a))}`
  const out: Shape[] = [dot(w)]
  for (let r = 30; r < Math.hypot(w, h); r += RING) {
    const outer = r + RING - 3
    let a = next()
    const end = a + 2 * Math.PI
    while (a < end - 0.01) {
      let len = (70 + next() * 190) / (r + RING / 2)
      if (a + len > end - 0.12) len = end - a
      len = Math.min(len, 3) // an SVG arc this short never needs the large-arc flag
      const b = a + len
      const tone = next()
      next() // keeps the tones of the approved drawing
      if (tone > 0.2) {
        out.push({
          d: `M${at(r, a + 1.5 / r)}A${r} ${r} 0 0 1 ${at(r, b - 1.5 / r)}L${at(outer, b - 1.5 / outer)}A${outer} ${outer} 0 0 0 ${at(outer, a + 1.5 / outer)}Z`,
          fill: true,
          opacity: tone * 0.9
        })
      }
      a = b
    }
  }
  return out
}

function mosaic(w: number, h: number): Shape[] {
  const g = 96
  const point = (i: number, j: number) => `${f((i - 0.5) * g + (cell(i, j, 0) - 0.5) * 60)} ${f((j - 0.5) * g + (cell(i, j, 1) - 0.5) * 60)}`
  const out: Shape[] = []
  for (let j = 0; j * g < h + g; j++) {
    for (let i = 0; i * g < w + g; i++) {
      const [a, b, c, d] = [point(i, j), point(i + 1, j), point(i, j + 1), point(i + 1, j + 1)]
      const halves = cell(i, j, 2) < 0.5 ? [[a, b, c], [b, d, c]] : [[a, b, d], [a, d, c]]
      halves.forEach((t, k) => out.push({ d: `M${t.join('L')}Z`, fill: true, opacity: 0.05 + cell(i, j, 3 + k) * 0.85 }))
    }
  }
  return out
}

export const PATTERNS: Record<Exclude<BackgroundId, 'plain'>, Pattern> = {
  rings: { opacity: 0.075, draw: rings },
  mosaic: { opacity: 0.075, draw: mosaic },
  ringMosaic: { opacity: 0.07, draw: ringMosaic },
  ringGrid: { opacity: 0.08, draw: ringGrid }
}
