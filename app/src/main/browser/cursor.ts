// The bot's cursor over its live page: a tiny transparent native view (the page is a native view too, so a DOM
// cursor would be drawn under it). Colour: the bot colour, the same hue as renderer/bots/BotAvatar `hueOf`.

import { MAIN_BOT, MAIN_BOT_NAME } from '../../shared/main-bot'

const HUES = [12, 32, 145, 175, 200, 230, 265, 300, 335]

export function botHue(name: string): number {
  let h = 0
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return HUES[h % HUES.length]
}

export const CURSOR_SIZE = { width: 120, height: 40 }

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** The bot's name on the cursor: the main assistant's default name, the others capitalised. */
export function labelOf(profile: string): string {
  if (!profile || profile === MAIN_BOT) return MAIN_BOT_NAME
  return profile[0].toUpperCase() + profile.slice(1)
}

/** The arrow (tip at 1,1) with the name label, as a data: URL page. */
export function cursorPage(profile: string): string {
  const color = `hsl(${botHue(profile)} 55% 55%)`
  const html =
    '<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:transparent;overflow:hidden;font:550 10.5px system-ui,-apple-system,sans-serif}' +
    `span{position:absolute;left:16px;top:16px;white-space:nowrap;border-radius:6px;background:${color};color:#fff;padding:2px 6px}</style>` +
    `<svg width="18" height="22" viewBox="0 0 18 22" style="position:absolute;left:0;top:0"><path d="M1 1l15 9-7 1.6L5.6 20z" fill="${color}" stroke="#fff" stroke-width="1.4"/></svg>` +
    `<span>${esc(labelOf(profile))}</span>`
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}
