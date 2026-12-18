import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ChatEvent, OpenedSession } from '../../shared/chat'
import type { NissoApi } from '../../shared/ipc'
import { useChatSession } from './useChatSession'

afterEach(() => {
  vi.unstubAllGlobals()
  delete document.documentElement.dataset.view
})

/** An open chat, and the owner's messages it shows after one said in the window `from`. */
async function opened() {
  let tell: (e: ChatEvent) => void = () => {}
  const off = () => {}
  window.nisso = {
    onChatEvent: (cb: typeof tell) => ((tell = cb), off),
    onChatRequest: () => off,
    onChatStatus: () => off,
    chatStatus: async () => 'live',
    chatClose: async () => undefined,
    chatOpen: async () => ({ rows: [], running: false, readOnly: false, hasOlder: false, title: null, pending: [] }) as unknown as OpenedSession
  } as unknown as NissoApi
  const { result } = renderHook(() => useChatSession('s1', 'kira'))
  await act(async () => {})
  return async (from: string): Promise<(string | undefined)[]> => {
    await act(async () => tell({ storedId: 's1', type: 'user.said', payload: { from, text: from } } as ChatEvent))
    return result.current.messages.filter((m) => m.role === 'user').map((m) => (m.parts[0]?.type === 'text' ? m.parts[0].text : undefined))
  }
}

it('a window does not show what it said itself a second time', async () => {
  const said = await opened()
  expect(await said('desktop')).toEqual([])
  expect(await said('edge')).toEqual(['edge'])
  document.documentElement.dataset.view = 'edge-chat'
  expect(await said('edge')).toEqual(['edge'])
})

it('where there is no document (the iPhone app) it is none of the Mac\'s windows', async () => {
  const said = await opened()
  vi.stubGlobal('document', undefined)
  expect(await said('desktop')).toEqual(['desktop'])
  expect(await said('edge')).toEqual(['desktop', 'edge'])
  expect(await said('phone')).toEqual(['desktop', 'edge'])
})
