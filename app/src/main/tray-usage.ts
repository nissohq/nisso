import type { ModelProviderOption } from '../shared/admin'
import { isClaude, sortWindows, timeLeft, usageLevel, WINDOW_LABEL_KEYS, type UsageLevel } from '../shared/usage'
import { tMain } from './i18n'
import { encodePng } from './tray-icon'

export interface TrayUsage {
  title: string
  rows: { label: string; pct: number; level: UsageLevel }[]
}

/** The subscription meter of the tray menu; null when no provider reports usage. */
export function trayUsage(plan: ModelProviderOption | null, now = Date.now()): TrayUsage | null {
  if (!plan?.usage.length) return null
  return {
    title: isClaude(plan) ? tMain('shell.usage.claude') : plan.name,
    rows: sortWindows(plan.usage).map((w) => {
      const pct = Math.min(100, Math.max(0, Math.round(w.usedPercent)))
      const left = timeLeft(w.resetsAt, now)
      const key = WINDOW_LABEL_KEYS[w.label]
      const label = `${key ? tMain(key) : w.label}: ${pct}%${left ? ` · ${tMain(left.key, left.params)}` : ''}`
      return { label, pct, level: usageLevel(pct) }
    })
  }
}

const BAR = { w: 56, h: 12, thick: 4 }
// `ok` is a template image (macOS colours it for the menu), the others keep their colour.
const COLORS: Record<UsageLevel, [number, number, number]> = { ok: [0, 0, 0], warn: [224, 142, 30], bad: [217, 65, 58] }
const TRACK_ALPHA = 0.2
const SAMPLES = 4

/** The bar in front of a menu row, `scale` pixels per point. */
export function usageBarPng(pct: number, level: UsageLevel, scale: number): Buffer {
  const w = BAR.w * scale, h = BAR.h * scale
  const r = (BAR.thick * scale) / 2
  const fillTo = (w * pct) / 100
  const rgba = Buffer.alloc(w * h * 4)
  // Distance to the bar's centre line: round caps at both ends.
  const inBar = (x: number, y: number, to: number) => to >= 2 * r && Math.hypot(x - Math.min(Math.max(x, r), to - r), y - h / 2) <= r
  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      let track = 0, fill = 0
      for (let s = 0; s < SAMPLES * SAMPLES; s++) {
        const x = px + ((s % SAMPLES) + 0.5) / SAMPLES, y = py + (Math.floor(s / SAMPLES) + 0.5) / SAMPLES
        // Any usage shows at least a dot.
        if (pct > 0 && inBar(x, y, Math.max(fillTo, 2 * r))) fill++
        else if (inBar(x, y, w)) track++
      }
      const n = SAMPLES * SAMPLES
      const a = (fill + track * TRACK_ALPHA) / n
      // The track stays grey next to a coloured fill.
      const grey = level === 'ok' ? 0 : 128
      const mix = a === 0 ? 0 : fill / n / a
      const at = (py * w + px) * 4
      COLORS[level].forEach((c, i) => (rgba[at + i] = Math.round(c * mix + grey * (1 - mix))))
      rgba[at + 3] = Math.round(a * 255)
    }
  }
  return encodePng(w, h, rgba)
}
