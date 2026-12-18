import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InboxItem } from '../../shared/inbox'
import type { NissoApi } from '../../shared/ipc'
import { BotHome } from '../bots/home/BotHome'
import type { ChatStart } from '../chat/start'
import { ChatView } from '../chat/ChatView'
import { SecretCard } from '../chat/requests/SecretCard'
import { ClarifyCard } from '../chat/requests/ClarifyCard'
import { StartComposer } from '../chat/StartComposer'
import { mockChatApi, opened } from '../chat/testApi'
import { DocEditor } from '../docs/DocEditor'
import { BOT, connected, mockGuest, show } from '../guest/testApi'
import { InlineAnswer } from '../home/InlineAnswer'
import { QuestionCard } from '../home/QuestionCard'
import { VaultKeyDialog } from '../manage/VaultKeyDialog'
import { Conversation } from '../mobile/Conversation'
import { NavProvider, type Nav } from '../shell/Nav'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'
import { keptTakes, resetTakes } from './takes'
import { fakeAudio, type FakeAudio } from './test-audio'
import { withDictation } from './test-nisso'

let mic: FakeAudio
beforeEach(() => void (mic = fakeAudio()))
afterEach(() => {
  cleanup()
  resetTakes()
  vi.unstubAllGlobals()
})
const settle = () => act(() => new Promise((r) => setTimeout(r, 5)))
const button = (within_: HTMLElement = document.body) => within(within_).findByRole('button', { name: 'Dictate' })
async function press(b: HTMLElement) {
  await act(async () => fireEvent.click(b))
}
async function dictate(b: HTMLElement) {
  await press(b)
  await act(() => mic.open())
  act(() => mic.speak(1))
  await press(b)
  await settle()
}
const field = (name?: string) => screen.getByRole<HTMLTextAreaElement>('textbox', name ? { name } : undefined)
const write = (el: HTMLElement, value: string) => act(() => void fireEvent.change(el, { target: { value } }))

describe('the chat', () => {
  const openChat = async () => {
    const m = mockChatApi()
    m.api.chatOpen.mockImplementation(async (id: string) => opened(id, { rows: [] }))
    const d = withDictation()
    const v = render(<ChatView storedId="s1" profile="default" />)
    await settle()
    return { ...m, ...v, d }
  }
  it('the text lands at the cursor and is not sent', async () => {
    const { api } = await openChat()
    write(field(), 'Dear Ann, bye')
    field().setSelectionRange(8, 8)
    await dictate(await button())
    expect(field().value).toBe('Dear Ann Hello there., bye')
    for (const f of [api.chatSubmit, api.chatCreate, api.chatSteer, api.chatSlash]) expect(f).not.toHaveBeenCalled()
  })
  it('another conversation never gets it: it waits for its own', async () => {
    const { rerender, d } = await openChat()
    let answer = (_t: string): void => undefined
    d.dictationTranscribe.mockReturnValue(new Promise((r) => (answer = r)))
    await dictate(await button())
    rerender(<ChatView storedId="s2" profile="default" />)
    await settle()
    answer('For the first.')
    await settle()
    expect(field().value).toBe('')
    expect(keptTakes()).toHaveLength(1)
    rerender(<ChatView storedId="s1" profile="default" />)
    await settle()
    expect(field().value).toBe('For the first.')
    expect(keptTakes()).toHaveLength(0)
  })
  it('a new conversation that gets its id meanwhile takes it, the next new one does not', async () => {
    mockChatApi()
    const d = withDictation()
    let answer = (_t: string): void => undefined
    d.dictationTranscribe.mockImplementation(() => new Promise((r) => (answer = r)))
    const { rerender } = render(<ChatView storedId={null} profile="default" />)
    await settle()
    await dictate(await button())
    write(field(), 'Go on')
    await act(async () => void fireEvent.keyDown(field(), { key: 'Enter' }))
    await waitFor(() => expect(window.nisso.chatSubmit).toHaveBeenCalled())
    rerender(<ChatView storedId="new1" profile="default" />)
    await settle()
    answer('And this.')
    await settle()
    expect(field().value).toBe('And this.')

    rerender(<ChatView storedId={null} profile="default" />)
    await settle()
    write(field(), '')
    await dictate(await button())
    rerender(<ChatView storedId="s9" profile="default" />)
    await settle()
    rerender(<ChatView storedId={null} profile="default" />)
    answer('Lost?')
    await settle()
    expect(field().value).toBe('')
    expect(keptTakes()).toMatchObject([{ text: 'Lost?' }])
  })
  it("a bot's question with a free answer has one, one with choices has none", async () => {
    mockChatApi()
    withDictation()
    const questions = [{ qid: 'q1', question: 'Which?', choices: ['A', 'B'] }, { qid: 'q2', question: 'What title?' }]
    render(<ClarifyCard request={{ id: 'r', method: 'clarify', params: { questions } }} onRespond={async () => {}} />)
    await dictate(await button())
    expect(field('What title?').value).toBe('Hello there.')
  })
  it('a lent bot too', async () => {
    mockGuest([connected()])
    withDictation()
    show(<ChatView storedId={null} profile={BOT} />)
    await dictate(await button())
    expect(field().value).toBe('Hello there.')
  })
})

describe('a composer that starts a conversation', () => {
  type Opened = { draft?: string; send?: boolean; start?: ChatStart }
  const later = () => {
    let answer = (_t: string): void => undefined
    const d = withDictation()
    d.dictationTranscribe.mockImplementation(() => new Promise((r) => (answer = r)))
    return (text: string) => act(async () => answer(text))
  }
  const api = () => {
    const m = mockChatApi()
    Object.assign(m.api, { inbox: vi.fn(async () => []), onInbox: vi.fn(() => () => {}), bots: vi.fn(async () => []), botLifecycle: vi.fn(async () => []), sessions: vi.fn(async () => []) })
    return m
  }
  const opens = () => vi.fn<Nav['openSession']>()
  const shown = (composer: React.ReactNode, openSession: Nav['openSession']) => <NavProvider value={{ openSession, openBot: vi.fn() } as unknown as Nav}>{composer}</NavProvider>
  const openedBy = (f: ReturnType<typeof opens>): Opened => ({ draft: f.mock.calls[0][2], send: f.mock.calls[0][3], start: f.mock.calls[0][4] })
  const send = () => act(async () => void fireEvent.keyDown(field(), { key: 'Enter' }))

  describe.each([
    ['Home', () => <StartComposer />],
    ["a bot's home", () => <BotHome name="default" />]
  ])('%s', (_name, composer) => {
    it('gets the text, and sends nothing', async () => {
      api()
      withDictation()
      const openSession = opens()
      render(shown(composer(), openSession))
      await dictate(await button())
      expect(field().value).toBe('Hello there.')
      expect(openSession).not.toHaveBeenCalled()
      write(field(), 'Go')
      await send()
      expect(openedBy(openSession).start?.dictation).toBeUndefined()
    })

    it('sent before the text is there: the conversation that was started gets it, after its first message; the next one never', async () => {
      const { api: chat } = api()
      const answer = later()
      const openSession = opens()
      const home = render(shown(composer(), openSession))
      await dictate(await button())
      write(field(), 'Go on')
      await send()
      const o = openedBy(openSession)
      expect(o).toMatchObject({ draft: 'Go on', send: true, start: { dictation: expect.any(String) } })
      home.unmount()
      await answer('And this.')
      await settle()
      expect(keptTakes()).toMatchObject([{ text: 'And this.' }])

      // Home again, before the conversation could take it.
      const again = render(shown(composer(), openSession))
      await settle()
      expect(field().value).toBe('')
      again.unmount()

      let created = (_s: ReturnType<typeof opened>): void => undefined
      chat.chatCreate.mockReturnValue(new Promise((r) => (created = r)))
      render(<ChatView storedId={null} profile="default" draft={o.draft} sendDraft={o.send} start={o.start} />)
      await settle()
      await act(async () => created(opened('new1', { title: null })))
      await waitFor(() => expect(chat.chatSubmit).toHaveBeenCalledOnce())
      expect((chat.chatSubmit.mock.calls as unknown[][])[0][1]).toBe('Go on')
      await waitFor(() => expect(field().value).toBe('And this.'))
      expect(keptTakes()).toEqual([])
      expect(chat.chatSubmit).toHaveBeenCalledOnce()
    })
  })
})

it('a new conversation that is given to another bot takes what is being dictated with it', async () => {
  mockChatApi()
  Object.assign(window.nisso, { bots: vi.fn(async () => [{ name: 'default', displayName: 'Nisso', state: 'idle' }, { name: 'nim', displayName: 'Nim', state: 'idle' }]) })
  withDictation()
  const given = vi.fn()
  const { unmount } = render(<ChatView storedId={null} profile="default" onPickBot={given} />)
  await settle()
  await press(await button())
  await act(() => mic.open())
  act(() => mic.speak(1))
  fireEvent.click(await screen.findByRole('button', { name: /: Nisso$/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Nim' }))
  const [to, kept] = given.mock.calls[0]
  unmount()
  render(<ChatView storedId={null} profile={to} draft={kept.draft} start={kept.start} />)
  await settle()
  await press(await button())
  await settle()
  expect(field().value).toBe('Hello there.')
})

describe('the phone makes its link again', () => {
  const props = { profile: 'default', backLabel: 'Back', onBack: vi.fn(), onCreated: vi.fn(), onPickBot: vi.fn() }
  it('a new conversation goes on recording, and gets the text', async () => {
    mockChatApi()
    withDictation()
    const { rerender } = render(<Conversation {...props} resumeKey={1} />)
    await settle()
    await press(await button())
    await act(() => mic.open())
    act(() => mic.speak(1))
    rerender(<Conversation {...props} resumeKey={2} />)
    await settle()
    expect(await button()).toHaveAttribute('aria-pressed', 'true')
    expect(mic.isReleased()).toBe(false)
    await press(await button())
    await settle()
    expect(field().value).toBe('Hello there.')
  })
  it('another new conversation after it does not get it', async () => {
    mockChatApi()
    let answer = (_t: string): void => undefined
    withDictation().dictationTranscribe.mockReturnValue(new Promise((r) => (answer = r)))
    const { rerender } = render(<Conversation {...props} resumeKey={1} />)
    await settle()
    await dictate(await button())
    rerender(<Conversation {...props} session="s1" resumeKey={1} />)
    await settle()
    rerender(<Conversation {...props} resumeKey={1} />)
    await settle()
    answer('For the first.')
    await settle()
    expect(field().value).toBe('')
    expect(keptTakes()).toMatchObject([{ text: 'For the first.' }])
  })
})

describe('answers', () => {
  const item = (o: Partial<InboxItem>): InboxItem => ({ key: 'k1', kind: 'approval', title: 'T', who: 'alfa', at: 1, ...o })
  const api = () => {
    const a = { inboxAnswerBlocked: vi.fn(), chatRespond: vi.fn(), approve: vi.fn(), requestChanges: vi.fn(), inboxSay: vi.fn(), bots: vi.fn(async () => []), botProfiles: vi.fn(async () => []), inboxTalk: vi.fn(async () => null) }
    window.nisso = a as unknown as NissoApi
    withDictation()
    return a
  }
  const BLOCKED: Partial<InboxItem> = { kind: 'blocked', blockKind: 'capability' }
  const clarify = { kind: 'chat-approval', requestId: 'r', request: { method: 'clarify', questions: [{ id: 'q', question: 'What title?' }] } } as Partial<InboxItem>
  it.each([
    ['a reply to a stopped task', BLOCKED, false],
    ['the same in the list', BLOCKED, true],
    ['the note to the bot', { kind: 'approval' }, false],
    ['a free answer', clarify, false]
  ] as const)('%s', async (_what, o, compact) => {
    const a = api()
    render(<InlineAnswer item={item(o as Partial<InboxItem>)} compact={compact} />)
    await dictate(await button())
    expect(field().value).toBe('Hello there.')
    for (const f of [a.inboxAnswerBlocked, a.chatRespond, a.approve]) expect(f).not.toHaveBeenCalled()
  })
  it('what should be changed', async () => {
    const a = api()
    render(<InlineAnswer item={item({ kind: 'failed', taskId: 't' })} />)
    await press(screen.getByRole('button', { name: 'Retry with instructions' }))
    await dictate(await button())
    expect(field().value).toBe('Hello there.')
    expect(a.requestChanges).not.toHaveBeenCalled()
  })
  it("the first message to a bot's question", async () => {
    const a = api()
    render(<QuestionCard item={item({ kind: 'ask', ask: { askId: 'a1', question: 'Which?', expectsAnswer: true, profile: 'alfa' } } as Partial<InboxItem>)} title="T" question="Which?" nameOf={(p) => p} onDone={() => {}} />)
    await settle()
    await dictate(await button())
    expect(field().value).toBe('Hello there.')
    expect(a.inboxSay).not.toHaveBeenCalled()
  })
})

it("a secret's field has no microphone button", async () => {
  mockChatApi()
  withDictation()
  render(
    <>
      <SecretCard request={{ id: 'r', method: 'sudo', params: {} }} onRespond={async () => {}} />
      <SecretCard request={{ id: 'r2', method: 'secret', params: { prompt: 'Key?' } }} onRespond={async () => {}} />
      <VaultKeyDialog mode="new" onSubmit={() => {}} onClose={() => {}} />
    </>
  )
  await settle()
  expect(document.querySelectorAll('input').length).toBeGreaterThan(2)
  expect(screen.queryByRole('button', { name: 'Dictate', hidden: true })).toBeNull()
})

describe('a document', () => {
  const PATH = '/h/plan.md'
  const openDoc = async (readOnly = false) => {
    const docWrite = vi.fn(async () => ({ ok: true, hash: 'h2', mtime: 2 }))
    window.nisso = {
      docOpen: vi.fn(async () => ({ path: PATH, text: '# Plan\n\nOne\n', hash: 'h1', mtime: 1, ...(readOnly ? { readOnly: true } : {}) })),
      docWrite, docVersions: vi.fn(async () => []), docWatch: vi.fn(async () => {}), docUnwatch: vi.fn(async () => {}), docStash: vi.fn(async () => null),
      docLinks: vi.fn(async () => ({ incoming: [], outgoing: [] })), onDocChanged: () => () => {}, onDocPresence: () => () => {},
      bots: vi.fn(async () => []), botProfiles: vi.fn(async () => [])
    } as unknown as NissoApi
    withDictation().dictationTranscribe.mockResolvedValue('and *two*')
    render(
      <PaneHostProvider value={{ open: vi.fn() } as unknown as PaneHost}>
        <NavProvider value={{ openSession: vi.fn() } as unknown as Nav}>
          <DocEditor path={PATH} place={null} favorite={false} onFavorite={() => {}} onCrumb={() => {}} onClose={() => {}} onOpenDoc={() => {}} />
        </NavProvider>
      </PaneHostProvider>
    )
    await waitFor(() => expect(document.querySelector('.doc-prose')?.textContent).toContain('One'))
    return docWrite
  }
  it('gets it as plain text, and is saved as ever', async () => {
    const docWrite = await openDoc()
    await dictate(await button())
    expect(document.querySelector('.doc-prose p')!.textContent).toBe('One and *two*')
    await waitFor(() => expect(docWrite).toHaveBeenCalledWith(PATH, '# Plan\n\nOne and \\*two\\*\n', 'h1'), { timeout: 2500 })
  })
  it('that is only read has no button', async () => {
    await openDoc(true)
    await settle()
    expect(screen.queryByRole('button', { name: 'Dictate' })).toBeNull()
  })
})
