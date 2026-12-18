// @vitest-environment node
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const handlers = vi.hoisted(() => new Map<string, (...a: unknown[]) => unknown>())
vi.mock('electron', () => ({ ipcMain: { handle: (ch: string, fn: (...a: unknown[]) => unknown) => handlers.set(ch, fn) } }))

import type { BrowserWindow } from 'electron'
import { markEdgeWindow } from './edge/edge-window'
import { handleIpc, setIpcRenderer } from './ipc-guard'

const PACKAGED = 'file:///Applications/Nisso.app/Contents/Resources/app.asar/out/renderer/index.html'
const frame = (url: string, parent: unknown = null) => ({ senderFrame: { url, parent } })
const fn = vi.fn((...a: unknown[]) => a)
const call = async (event: unknown, ...a: unknown[]) => handlers.get('ch')!(event, ...a)

beforeEach(() => {
  fn.mockClear()
  setIpcRenderer(PACKAGED)
  handleIpc('ch', fn)
})

describe('handleIpc', () => {
  it('passes the arguments on for the top frame of our own page', async () => {
    expect(await call(frame(PACKAGED), 'a', 2)).toEqual(['a', 2])
    expect(await call(frame(`${PACKAGED}?x=1#/files`), 'b')).toEqual(['b'])
  })

  it('refuses a subframe, another page, a gone frame and an event without one', async () => {
    const bad = [
      frame(PACKAGED, { url: PACKAGED }), frame('http://127.0.0.1:9782/apps/demo/', { url: PACKAGED }), frame('http://127.0.0.1:9782/apps/demo/'),
      frame('file:///tmp/evil.html'), frame(PACKAGED.replace('index.html', 'mobile.html')), frame('about:blank'), frame(''), { senderFrame: null }, {}
    ]
    for (const e of bad) await expect(call(e, 'x'), JSON.stringify(e)).rejects.toThrow('⟦common.noPermission⟧')
    expect(fn).not.toHaveBeenCalled()
  })

  it('in development the dev server’s origin is our page, nothing else is', async () => {
    setIpcRenderer('http://localhost:5173')
    expect(await call(frame('http://localhost:5173/index.html#x'), 1)).toEqual([1])
    for (const url of ['http://localhost:5174/', 'http://127.0.0.1:5173/', PACKAGED]) await expect(call(frame(url))).rejects.toThrow()
    await expect(call(frame('http://localhost:5173/', { url: 'http://localhost:5173/' }))).rejects.toThrow()
  })

  it('an install path that is escaped differently is still our page', async () => {
    const dir = '/Users/anna/Zoë [x]/My ~Apps^/Nisso.app/index.html'
    setIpcRenderer(pathToFileURL(dir).href)
    expect(await call(frame(`file://${encodeURI(dir)}`), 1)).toEqual([1])
    expect(await call(frame(`file://${encodeURI(dir).replace('~', '%7E').replace('[', '%5B')}`), 1)).toEqual([1])
  })

  it('a call from an edge window goes to its own handler, when there is one', async () => {
    const sender = {}
    markEdgeWindow({ webContents: sender } as unknown as BrowserWindow)
    const edgeFn = vi.fn(() => 'edge')
    handleIpc('two', () => 'app', edgeFn)
    const two = async (e: object, ...a: unknown[]) => handlers.get('two')!(e, ...a)
    expect(await two({ ...frame(PACKAGED), sender }, 1)).toBe('edge')
    expect(edgeFn).toHaveBeenCalledWith(1)
    expect(await two({ ...frame(PACKAGED), sender: {} })).toBe('app')
    expect(await call({ ...frame(PACKAGED), sender }, 'a')).toEqual(['a'])
    await expect(two({ ...frame('file:///tmp/evil.html'), sender })).rejects.toThrow('⟦common.noPermission⟧')
  })

  it('refuses everyone until our own page is known', async () => {
    setIpcRenderer(null)
    await expect(call(frame(PACKAGED))).rejects.toThrow()
  })

  it('is the only way a channel is registered', () => {
    const root = import.meta.dirname
    const users = (fs.readdirSync(root, { recursive: true }) as string[])
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .filter((f) => /ipcMain\s*\.\s*(handle|handleOnce|on|once)\b/.test(fs.readFileSync(path.join(root, f), 'utf8')))
    expect(users).toEqual(['ipc-guard.ts'])
  })
})
