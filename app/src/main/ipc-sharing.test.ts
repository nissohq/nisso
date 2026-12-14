// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const e = vi.hoisted(() => ({
  handlers: new Map<string, (...a: unknown[]) => unknown>(),
  app: { isPackaged: false, getPath: () => '/tmp/nisso-test-userdata', on: vi.fn() }
}))
vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (...a: unknown[]) => unknown) => e.handlers.set(ch, (_e, ...a) => fn({ senderFrame: { url: 'file:///app/index.html', parent: null } }, ...a)), removeHandler: (ch: string) => e.handlers.delete(ch) },
  BrowserWindow: { getAllWindows: () => [] },
  shell: {},
  app: e.app
}))
vi.mock('./sharing/guest/route', () => ({
  routeRemote: vi.fn((t: Record<string, unknown>) => ({ ...t, 'nisso:test': () => 'routed' }))
}))

import { IPC } from '../shared/ipc'
import { APP_NAMES } from '../shared/coexist'
import { SHARING_GUEST_METHODS } from '../shared/sharing-guest'
import { SHARING_HOST_METHODS } from '../shared/sharing-host'
import { registerFallbackIpc, registerIpc } from './ipc'
import { setIpcRenderer } from './ipc-guard'
import { Connections } from './sharing/guest/connections'
import { GuestMcp } from './sharing/guest/mcp-lend'

const METHODS = [...SHARING_HOST_METHODS, ...SHARING_GUEST_METHODS]
const services = (extra: object = { sharing: {} }) => ({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: {}, ...extra }) as never
const call = async (ch: string): Promise<unknown> => e.handlers.get(ch)!({}, 'x', {})

beforeEach(() => {
  setIpcRenderer('file:///app/index.html')
  e.handlers.clear()
  e.app.isPackaged = false
  vi.unstubAllEnvs()
})

describe('sharing over IPC', () => {
  it('is there in development', async () => {
    registerIpc(services())
    expect(await call(IPC.sharingAvailable)).toBe(true)
    for (const m of SHARING_HOST_METHODS) await expect(call(IPC[m]), m).rejects.toThrow('⟦sharing.unavailable⟧')
    expect(await call(IPC.guestConnections)).toEqual([])
  })

  it('lets go of the hosts when the app quits', () => {
    e.app.on.mockClear()
    const close = vi.spyOn(Connections.prototype, 'close')
    const stop = vi.spyOn(GuestMcp.prototype, 'close')
    registerIpc(services())
    const quit = e.app.on.mock.calls.filter(([event]) => event === 'before-quit')
    expect(quit).toHaveLength(1)
    expect(close).not.toHaveBeenCalled()
    expect(stop).not.toHaveBeenCalled()
    quit[0][1]()
    expect(close).toHaveBeenCalledTimes(1)
    // The guest's own MCP servers end too: their stdio children do not outlive the app.
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('refuses everything in a packaged app started with it turned off', async () => {
    e.app.isPackaged = true
    vi.stubEnv(`${APP_NAMES.envPrefix}SHARING`, '0')
    registerIpc(services())
    expect(await call(IPC.sharingAvailable)).toBe(false)
    for (const m of METHODS) await expect(call(IPC[m]), m).rejects.toThrow('⟦sharing.unavailable⟧')
  })

  it('is there in a packaged app by default', async () => {
    e.app.isPackaged = true
    for (const v of ['', '1', 'true']) {
      vi.stubEnv(`${APP_NAMES.envPrefix}SHARING`, v)
      registerIpc(services())
      expect(await call(IPC.sharingAvailable)).toBe(true)
    }
  })

  it('refuses without the services (the app did not start)', async () => {
    registerIpc(services({}))
    expect(await call(IPC.sharingAvailable)).toBe(false)
    registerFallbackIpc(new Error('boom'))
    for (const m of [...METHODS, 'sharingAvailable'] as const) await expect(call(IPC[m]), m).rejects.toThrow('boom')
  })

  it("only the desktop's table goes to remote bots: the phone's stays as it was", async () => {
    const extra = { 'nisso:test': () => 'local' }
    const bridge = registerIpc(services(), extra)
    expect(await call('nisso:test')).toBe('routed')
    expect(await bridge['nisso:test']()).toBe('local')
  })

  it("a message counts as the owner's at the Mac only from the desktop's table, not from the phone's", async () => {
    const said = vi.fn()
    const extra = Object.fromEntries([IPC.chatSubmit, IPC.chatSteer, IPC.chatSlash].map((ch) => [ch, () => 'ok']))
    const bridge = registerIpc(services({ sharing: {}, ownerTurns: { said } }), extra)
    for (const ch of Object.keys(extra)) {
      said.mockClear()
      await call(ch)
      expect(said.mock.calls, ch).toEqual([['x', 'desk']])
      await bridge[ch]('x', 'hi')
      expect(said.mock.calls.at(-1), ch).toEqual(['x', 'elsewhere'])
    }
  })

  it('nothing goes to remote bots when sharing is off', async () => {
    e.app.isPackaged = true
    vi.stubEnv(`${APP_NAMES.envPrefix}SHARING`, '0')
    registerIpc(services(), { 'nisso:test': () => 'local' })
    expect(await call('nisso:test')).toBe('local')
  })
})
