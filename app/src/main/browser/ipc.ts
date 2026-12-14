// The Browser IPC table. Every argument is checked here: the renderer names a profile and a rectangle, never a
// webContents. All of these are 'denied' for the phone (shared/remote.ts).
import { LocalizedError } from '../../shared/i18n/errors'
import { IPC } from '../../shared/ipc'
import type { BrowserNavOp, BrowserRect, BrowserTabOp, TakeoverAnswer } from '../../shared/browser'
import type { BrowserService } from './service'

const PROFILE = /^[A-Za-z0-9._-]{1,64}$/
const ID = /^[A-Za-z0-9_-]{1,64}$/

const bad = (code: string): never => {
  throw new LocalizedError(code)
}
const prof = (p: unknown): string => (typeof p === 'string' && PROFILE.test(p) ? p : bad('browser.invalidProfile'))
const id = (v: unknown): string => (typeof v === 'string' && ID.test(v) ? v : bad('common.invalidId'))

function rect(v: unknown): BrowserRect | null {
  if (v === null || v === undefined) return null
  const r = v as Record<string, unknown>
  const nums = [r.x, r.y, r.width, r.height]
  if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n))) return bad('browser.invalidRect')
  return { x: r.x as number, y: r.y as number, width: r.width as number, height: r.height as number }
}

function tabOp(v: unknown): BrowserTabOp {
  const o = (v ?? {}) as Record<string, unknown>
  if (o.op === 'new') return { op: 'new' }
  if (o.op === 'select' || o.op === 'close') return { op: o.op, id: id(o.id) }
  return bad('browser.unknownTabOp')
}

const NAV: readonly BrowserNavOp[] = ['back', 'forward', 'reload']
const ANSWERS: readonly TakeoverAnswer[] = ['done', 'skipped', 'vault']

export function browserHandlers(svc: () => BrowserService): Record<string, (...args: never[]) => unknown> {
  return {
    [IPC.browserState]: (p: unknown) => svc().refresh(prof(p)),
    [IPC.browserSetEnabled]: (p: unknown, on: unknown) => svc().setEnabled(prof(p), on === true),
    [IPC.browserAttach]: (p: unknown, r: unknown) => svc().attach(prof(p), rect(r)),
    [IPC.browserFreeze]: (p: unknown, on: unknown) => svc().freeze(prof(p), on === true),
    [IPC.browserNavigate]: (p: unknown, url: unknown) => svc().navigate(prof(p), typeof url === 'string' ? url.slice(0, 4096) : bad('browser.invalidUrl')),
    [IPC.browserNav]: (p: unknown, op: unknown) => svc().nav(prof(p), NAV.includes(op as BrowserNavOp) ? (op as BrowserNavOp) : bad('browser.unknownOp')),
    [IPC.browserTab]: (p: unknown, op: unknown) => svc().tab(prof(p), tabOp(op)),
    [IPC.browserHold]: (p: unknown, held: unknown) => svc().hold(prof(p), held === true),
    [IPC.browserTypeText]: (p: unknown, text: unknown) => svc().typeText(prof(p), typeof text === 'string' ? text.slice(0, 4096) : ''),
    [IPC.browserTakeoverAnswer]: (tid: unknown, a: unknown) => svc().takeoverAnswer(id(tid), ANSWERS.includes(a as TakeoverAnswer) ? (a as TakeoverAnswer) : bad('browser.unknownAnswer')),
    [IPC.browserClearData]: (p: unknown) => svc().clearData(prof(p))
  }
}
