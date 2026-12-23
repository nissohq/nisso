import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const CSS_FILES: string[] = [
  'theme.css',
  'ui/background-pattern.css',
  'cron/cron.css',
  'cron/cronSchedule.css',
  'tasks/tasks.css',
  'apps/apps.css',
  'chat/chat.css',
  'chat/turn.css',
  'chat/start-composer.css',
  'chat/panel/panel.css',
  'chat/panel/placeSettings.css',
  'chat/panel/placeGrid.css',
  'chat/panel/screen/screen.css',
  'bots/usage.css',
  'bots/create/bot-create.css',
  'bots/actions/bot-actions.css',
  'bots/list/bots-list.css',
  'bots/page/bot-page.css',
  'bots/page/sections/bot-usage.css',
  'settings/settings.css',
  'settings/sharing/sharing.css',
  'guest/guest.css',
  'mobile/mobile.css',
  'pane/pane.css',
  'search/search.css',
  'shell/sidebar.css',
  'viewers/viewers.css',
  'docs/docs.css',
  'dictation/dictation.css',
  'chat/panel/browser/browser.css',
  'onboarding/onboarding.css',
  'importer/importer.css',
  'homebase/guest-strip.css',
  'homebase/vps-shell.css',
  'homebase/vps-setup.css',
  'machines/machines.css',
  'projects/projects.css',
  'edge/edge.css'
]

const ROOT = join(__dirname, '..')

export function readCss(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
}

export interface CssRule {
  selector: string
  body: string
  media: string | null
}

/** Innermost `selector { body }` blocks, with the text of their enclosing @media prelude(s). */
export function rules(css: string): CssRule[] {
  const out: CssRule[] = []
  interface Frame {
    header: string
    bodyStart: number
    hasChild: boolean
  }
  const stack: Frame[] = []
  let headerStart = 0
  for (let i = 0; i < css.length; i++) {
    const ch = css[i]
    if (ch === '{') {
      if (stack.length) stack[stack.length - 1].hasChild = true
      stack.push({ header: css.slice(headerStart, i).trim(), bodyStart: i + 1, hasChild: false })
      headerStart = i + 1
    } else if (ch === '}') {
      const f = stack.pop()
      if (f && !f.hasChild) {
        const media = stack
          .map((s) => s.header)
          .filter((h) => h.startsWith('@media'))
          .join(' and ')
        out.push({ selector: f.header, body: css.slice(f.bodyStart, i), media: media || null })
      }
      headerStart = i + 1
    } else if (ch === ';' && stack.length === 0) {
      headerStart = i + 1
    }
  }
  return out
}

export function decls(body: string): Record<string, string> {
  const out: Record<string, string> = {}
  let depth = 0
  let start = 0
  const flush = (end: number): void => {
    const part = body.slice(start, end)
    const idx = part.indexOf(':')
    if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim()
  }
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (c === '(') depth++
    else if (c === ')') depth--
    else if (c === ';' && depth === 0) {
      flush(i)
      start = i + 1
    }
  }
  flush(body.length)
  return out
}

/** Index of the `)` closing the `(` at `open`. */
function closeParen(s: string, open: number): number {
  let depth = 0
  for (let i = open; i < s.length; i++) {
    if (s[i] === '(') depth++
    else if (s[i] === ')' && --depth === 0) return i
  }
  return -1
}

/** Splits `name, fallback...` at the first top-level comma. */
function splitVar(inner: string): { name: string; fallback: string | null } {
  let depth = 0
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '(') depth++
    else if (inner[i] === ')') depth--
    else if (inner[i] === ',' && depth === 0)
      return { name: inner.slice(0, i).trim(), fallback: inner.slice(i + 1).trim() }
  }
  return { name: inner.trim(), fallback: null }
}

function resolveValue(value: string, tokens: Record<string, string>, seen: string[] = []): string {
  let out = value
  for (let guard = 0; guard < 50; guard++) {
    const at = out.indexOf('var(')
    if (at < 0) break
    const open = at + 3
    const close = closeParen(out, open)
    if (close < 0) break
    const { name, fallback } = splitVar(out.slice(open + 1, close))
    let rep: string
    if (tokens[name] !== undefined && !seen.includes(name)) rep = resolveValue(tokens[name], tokens, [...seen, name])
    else if (fallback !== null) rep = resolveValue(fallback, tokens, seen)
    else rep = ''
    out = out.slice(0, at) + rep + out.slice(close + 1)
  }
  return out.replace(/\s+/g, ' ').trim()
}

/**
 * Token values of the plain `:root` rule for one scheme. light: `--x: var(--dk-x, L)` -> L;
 * dark: the `--dk-x: var(--is-dark) D` twin -> D. By default var() chains are resolved.
 */
export function schemeTokens(
  css: string,
  scheme: 'light' | 'dark',
  opts: { resolve?: boolean } = {}
): Record<string, string> {
  const raw: Record<string, string> = {}
  for (const r of rules(css)) {
    if (r.selector !== ':root' || r.media) continue
    for (const [k, v] of Object.entries(decls(r.body))) if (k.startsWith('--')) raw[k] = v
  }
  const tokens: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith('--dk-')) continue
    const m = /^var\((--dk-[\w-]+)\s*,/.exec(v)
    if (m) {
      const open = v.indexOf('(')
      const { fallback } = splitVar(v.slice(open + 1, closeParen(v, open)))
      if (scheme === 'light') {
        tokens[k] = (fallback ?? '').trim()
      } else {
        const twin = raw[m[1]]
        tokens[k] = twin !== undefined ? twin.replace(/^var\(--is-dark\)\s*/, '').trim() : (fallback ?? '').trim()
      }
    } else tokens[k] = v
  }
  if (opts.resolve === false) {
    for (const k of Object.keys(tokens)) tokens[k] = tokens[k].replace(/\s+/g, ' ').trim()
    return tokens
  }
  const resolved: Record<string, string> = {}
  for (const k of Object.keys(tokens)) resolved[k] = resolveValue(tokens[k], tokens, [k])
  return resolved
}

interface Rgba {
  r: number
  g: number
  b: number
  a: number
}

function parseColor(c: string): Rgba {
  let h = c.trim().replace('#', '')
  if (h.length === 3 || h.length === 4) h = h.split('').map((x) => x + x).join('')
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(h)) throw new Error(`not a hex colour: ${c}`)
  return {
    r: parseInt(h.slice(0, 2), 16),
    g: parseInt(h.slice(2, 4), 16),
    b: parseInt(h.slice(4, 6), 16),
    a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1
  }
}

function luminance({ r, g, b }: { r: number; g: number; b: number }): number {
  const f = (v: number): number => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
}

/** WCAG 2.x contrast; fg alpha is blended over the (opaque) bg. */
export function contrast(fg: string, bg: string): number {
  const b = parseColor(bg)
  const f = parseColor(fg)
  const mix = {
    r: f.r * f.a + b.r * (1 - f.a),
    g: f.g * f.a + b.g * (1 - f.a),
    b: f.b * f.a + b.b * (1 - f.a)
  }
  const l1 = luminance(mix)
  const l2 = luminance(b)
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1]
  return (hi + 0.05) / (lo + 0.05)
}
