// Pure view model of the Browser tab (BrowserPanel.dc.html): what the status bar, the address bar and the
// countdown say for a BrowserState. Kept apart from the component so the texts are tested without Electron.
import type { BrowserState, BrowserTab, TakeoverKind, TakeoverRequest } from '../../../../shared/browser'
import { translateLive as tr } from '../../../../shared/i18n/errors'

export type BarTone = 'watch' | 'ask' | 'control'

export interface StatusBar {
  tone: BarTone
  pill: string
  text: string
  /** Take over (blue when the engine waits for it), or none while the owner drives. */
  button?: { label: string; primary: boolean }
}

const KIND_KEYS: Record<TakeoverKind, string> = {
  sign_in: 'browser.kind.signIn',
  captcha: 'browser.kind.captcha',
  payment: 'browser.kind.payment',
  other: 'browser.kind.other'
}

/** "sign-in needed" in the UI language. */
export const kindText = (kind: TakeoverKind): string => tr(KIND_KEYS[kind])

export function activeTab(s: BrowserState): BrowserTab | undefined {
  return s.tabs.find((t) => t.active) ?? s.tabs[0]
}

/** A takeover waits for the owner (and he has not taken over yet). */
export function asking(s: BrowserState): TakeoverRequest | undefined {
  return s.takeover && s.takeover.status === 'pending' && s.control !== 'user-explicit' ? s.takeover : undefined
}

export function statusBar(s: BrowserState, bot: string): StatusBar {
  if (s.control !== 'bot') {
    return { tone: 'control', pill: tr('browser.bar.youDrive'), text: tr('browser.bar.youDriveText') }
  }
  const ask = asking(s)
  if (ask) return { tone: 'ask', pill: tr('browser.bar.waiting'), text: tr('browser.bar.stopped', { bot, kind: kindText(ask.kind) }), button: { label: tr('browser.bar.takeOver'), primary: true } }
  const tab = activeTab(s)
  const title = tab?.title?.trim() || (tab ? splitUrl(tab.url).host : '')
  const text = !tab ? tr('browser.bar.botsBrowser', { bot }) : tab.loading ? tr('browser.bar.opening', { bot, title }) : tr('browser.bar.workingOn', { bot, title })
  return { tone: 'watch', pill: tr('browser.bar.watching'), text, button: { label: tr('browser.bar.takeOver'), primary: false } }
}

/** host bright, the rest dim (the address bar). */
export function splitUrl(url: string): { host: string; rest: string; secure: boolean } {
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { host: url, rest: '', secure: false }
    return { host: u.host, rest: `${u.pathname === '/' && !u.search ? '' : u.pathname}${u.search}${u.hash}`, secure: u.protocol === 'https:' }
  } catch {
    return { host: url, rest: '', secure: false }
  }
}

/** 4:12 */
export function clock(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** "waits 28 more minute"; `short`: "waits 28 minute". */
export function waitsFor(expiresAt: number, now: number, short = false): string {
  const min = Math.max(1, Math.ceil((expiresAt - now) / 60_000))
  return tr(short ? 'browser.waitsForShort' : 'browser.waitsFor', { count: min })
}

/** The first letter of the site's own name (ads.google.com → G) for the tab's little tile. */
export function tileLetter(tab: BrowserTab): string {
  const labels = splitUrl(tab.url).host.split(':')[0].split('.').filter(Boolean)
  const name = labels.length >= 2 ? labels[labels.length - 2] : labels[0] ?? ''
  return (name[0] ?? tab.title.trim()[0] ?? '·').toUpperCase()
}
