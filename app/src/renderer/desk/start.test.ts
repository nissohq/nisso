import { expect, it, vi } from 'vitest'
import type { NissoApi } from '../../shared/ipc'
import { takeOverPrefs, withHost } from './start'

it('the server takes over the Mac\'s language, and the owner\'s name where it has none', async () => {
  const setAppPrefs = vi.fn()
  const api = (language: string, name: string) => ({ getAppPrefs: async () => ({ language }), userName: async () => name, setAppPrefs }) as never
  const info = { language: 'hu' as const, ownerName: 'Anna' }
  await takeOverPrefs(api('en', ''), info)
  expect(setAppPrefs).toHaveBeenLastCalledWith({ language: 'hu', ownerName: 'Anna' })
  await takeOverPrefs(api('hu', 'Bea'), info)
  expect(setAppPrefs).toHaveBeenCalledTimes(1)
})

it('Cmd+W is told by the app around the page; everything else is the server\'s', () => {
  let close: (id: number) => void = () => undefined
  const host = { onClose: (cb: typeof close) => ((close = cb), () => undefined), closeResult: vi.fn() }
  const inbox = vi.fn()
  const api = withHost({ inbox } as unknown as NissoApi, host as never, () => () => undefined)
  api.onPaneCloseRequest(() => true)
  close(7)
  expect(host.closeResult).toHaveBeenCalledWith(7, true)
  void api.inbox()
  expect(inbox).toHaveBeenCalled()
})

it('after a lost connection the open chats hear that the engine was away, and open again; a first connection says nothing', async () => {
  let link: (s: 'up' | 'down') => void = () => undefined
  const api = withHost({ onChatStatus: () => () => undefined, chatStatus: async () => 'live' } as unknown as NissoApi, {} as never, (cb) => ((link = cb), cb('down'), () => undefined))
  const heard: string[] = []
  const off = api.onChatStatus((s) => heard.push(s))
  link('up')
  await Promise.resolve()
  expect(heard).toEqual([])
  link('down')
  link('up')
  await vi.waitFor(() => expect(heard).toEqual(['off', 'live']))
  link('down')
  link('up')
  off()
  await new Promise((r) => setTimeout(r))
  expect(heard).toEqual(['off', 'live'])
})
