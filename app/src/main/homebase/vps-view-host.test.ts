// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { VPS_VIEW } from '../../shared/vps-view'
import { serveVpsView, type ViewIpc } from './vps-view-host'

it('answers the page of the VPS itself only, and takes only what it may ask for', () => {
  const on = new Map<string, (e: never, ...a: unknown[]) => unknown>()
  const ipc = { handle: (c: string, cb: never) => void on.set(c, cb), on: (c: string, cb: never) => void on.set(c, cb) } as unknown as ViewIpc
  const main = { url: 'https://203.0.113.7/desktop.html' }
  const d = { origin: 'https://203.0.113.7', mainFrame: () => main, info: vi.fn(() => ({}) as never), go: vi.fn(), ready: vi.fn(), closeResult: vi.fn(), others: vi.fn(() => []), openThere: vi.fn() }
  serveVpsView(ipc, d)
  const call = (c: string, frame: unknown, ...a: unknown[]) => on.get(c)!({ senderFrame: frame } as never, ...a)
  for (const bad of [null, { url: main.url }]) {
    expect(() => call(VPS_VIEW.info, bad)).toThrow()
    expect(() => call(VPS_VIEW.others, bad)).toThrow()
    call(VPS_VIEW.openThere, bad, 'k')
    call(VPS_VIEW.go, bad, 'mac')
    call(VPS_VIEW.ready, bad)
  }
  main.url = 'https://evil.example/'
  call(VPS_VIEW.go, main, 'mac')
  expect(() => call(VPS_VIEW.info, main)).toThrow()
  expect(d.go).not.toHaveBeenCalled()
  expect(d.openThere).not.toHaveBeenCalled()
  expect(d.others).not.toHaveBeenCalled()
  expect(d.ready).not.toHaveBeenCalled()
  main.url = 'https://203.0.113.7/desktop.html'
  for (const to of ['mac', 'setup', 'add', 'guest:0123456789abcdef', 'guest:x', 'https://evil.example', 5, null]) call(VPS_VIEW.go, main, to)
  for (const key of ['ask:1', 7, 'x'.repeat(1001)]) call(VPS_VIEW.openThere, main, key)
  expect(d.openThere.mock.calls).toEqual([['ask:1']])
  expect(call(VPS_VIEW.others, main)).toEqual([])
  expect(d.go.mock.calls.map((c) => c[0])).toEqual(['mac', 'setup', 'add', 'guest:0123456789abcdef'])
})
