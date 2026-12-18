import { act, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ConnectionView } from '../../shared/sharing-guest'
import { mentionsRemote } from '../../main/sharing/guest/route'
import { BOT, CONN, connected, SHARE, lent, mockGuest, show } from '../guest/testApi'
import { setNewChatBot, useNewChatBot } from '../hooks/usePrimaryBot'
import { PaneStoreProvider, createPaneStore, usePane, usePaneStore } from '../pane/store'
import { renderTab } from '../pane/renderers'

const TEAM = [{ name: 'default', displayName: 'Nisso' }, { name: 'sage', displayName: 'Sage' }]

function Shown() {
  const pane = usePane()
  const { close, retitle, retarget, giveTo } = usePaneStore()
  const tab = pane.tabs[0]
  return <div key={tab.id}>{renderTab(tab, { items: [], close, retitle, retarget, giveTo })}</div>
}

async function open(profile = 'default', list: ConnectionView[] = [connected()]) {
  const m = mockGuest(list)
  Object.assign(window.nisso, { bots: vi.fn(async () => TEAM) })
  const store = createPaneStore(null)
  store.open({ kind: 'chat', sessionId: '', profile, title: 'New' })
  show(
    <PaneStoreProvider value={store}>
      <Shown />
    </PaneStoreProvider>
  )
  await act(async () => {})
  return { ...m, store }
}
const trigger = () => screen.getByRole('button', { name: /^Who you talk to/ })
const row = (name: RegExp) => within(screen.getByRole('dialog', { name: 'Bots' })).getByRole('button', { name })
const box = () => screen.getByRole<HTMLTextAreaElement>('textbox')

test('a new conversation goes to another own bot, then to a lent one, and back; the text stays', async () => {
  const { store, api } = await open()
  await userEvent.type(box(), 'look into this')
  await userEvent.click(trigger())
  await userEvent.click(row(/Sage/))
  expect(box()).toHaveValue('look into this')
  expect(box().placeholder).toContain('Sage')
  await userEvent.click(trigger())
  expect(screen.getByRole('group', { name: /Oscar/ })).toBeInTheDocument()
  await userEvent.click(row(/Researcher/))
  expect(store.getState().tabs[0]).toMatchObject({ profile: BOT })
  expect(screen.getByRole('heading', { name: 'Researcher' })).toBeInTheDocument()
  expect(box()).toHaveValue('look into this')
  await userEvent.click(trigger())
  await userEvent.click(row(/Nisso/))
  expect(box()).toHaveValue('look into this')
  await userEvent.type(box(), '{Enter}')
  await waitFor(() => expect(api.chatSubmit).toHaveBeenCalled())
  await waitFor(() => expect(screen.queryByRole('button', { name: /^Who you talk to/ })).toBeNull())
})

test('files go along to an own bot, and not to a lent one', async () => {
  const { store } = await open()
  Object.assign(window.nisso, { chatUploadFile: vi.fn(async () => ({ path: '/up/a.txt' })) })
  await userEvent.upload(document.querySelector<HTMLInputElement>('input[type=file]')!, new File(['x'], 'a.txt'))
  await waitFor(() => expect(trigger()).toBeEnabled())
  await userEvent.click(trigger())
  await userEvent.click(row(/Sage/))
  expect(screen.getByText('a.txt')).toBeInTheDocument()
  await act(async () => {})
  expect(window.nisso.chatForgetFile).not.toHaveBeenCalled()
  await userEvent.click(trigger())
  await userEvent.click(row(/Researcher/))
  expect(store.getState().tabs[0]).toMatchObject({ profile: BOT })
  expect(screen.queryByText('a.txt')).toBeNull()
  await waitFor(() => expect(window.nisso.chatForgetFile).toHaveBeenCalledExactlyOnceWith('/up/a.txt'))
})

test('a lent bot that cannot be written to says why; a host that is gone is not listed', async () => {
  await open('default', [connected({ bots: [lent({ remaining: 0 })] }), connected({ id: 'fedcba9876543210', hostName: 'Zed', state: 'ended' })])
  await userEvent.click(trigger())
  expect(row(/Researcher/)).toBeDisabled()
  expect(row(/Researcher/)).toHaveTextContent('used up for today')
  expect(screen.queryByRole('group', { name: /Zed/ })).toBeNull()
})

test('a lent bot whose host is away can be changed for another', async () => {
  const { store } = await open(BOT, [connected({ state: 'unreachable' })])
  await userEvent.click(trigger())
  await userEvent.click(row(/Sage/))
  expect(store.getState().tabs[0]).toMatchObject({ profile: 'sage' })
})

test('the default of new conversations: a lent bot while it is lent, else the primary one', async () => {
  const m = mockGuest()
  let prefs: Record<string, unknown> = { primaryBot: 'sage' }
  Object.assign(window.nisso, {
    bots: vi.fn(async () => TEAM),
    getAppPrefs: vi.fn(async () => prefs),
    setAppPrefs: vi.fn(async (p: object) => (prefs = { ...prefs, ...p }))
  })
  const { result } = renderHook(() => useNewChatBot())
  await waitFor(() => expect(result.current).toBe('sage'))
  await act(() => setNewChatBot(BOT))
  expect(prefs).toEqual({ primaryBot: 'sage', newChatBot: { connection: CONN, share: SHARE } })
  expect(mentionsRemote(prefs)).toBe(false) // such a call would not reach this machine's settings
  expect(result.current).toBe(BOT)
  m.changed([connected({ state: 'unreachable' })])
  expect(result.current).toBe(BOT)
  m.changed([connected({ bots: [] })])
  expect(result.current).toBe('sage')
})
