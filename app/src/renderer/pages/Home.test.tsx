import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { InboxItem } from '../../shared/inbox'
import type { NissoApi } from '../../shared/ipc'
import { createI18n } from '../../shared/i18n'
import { clearRunsCache } from '../cron/runsData'
import { I18nProvider } from '../i18n/I18nProvider'
import { project, projectsApi } from '../projects/testApi'
import { NavProvider } from '../shell/Nav'
import { PaneHostProvider } from '../shell/PaneHost'
import { Home } from './Home'

const nowS = () => Math.floor(Date.now() / 1000)

function mount(items: InboxItem[] = [], api: Partial<Record<keyof NissoApi, unknown>> = {}, lang?: 'hu') {
  window.nisso = {
    bots: vi.fn(async () => [{ name: 'writer', displayName: 'Writer', state: 'idle' }]),
    cronJobs: vi.fn(async () => []),
    goals: vi.fn(async () => []),
    onGoals: vi.fn(() => () => {}),
    sessions: vi.fn(async () => [{ id: 's1', title: 'A weekly report', preview: null, lastActive: nowS(), source: 'desktop', profile: 'writer' }]),
    getAppPrefs: vi.fn(async () => ({ ownerName: 'Anna' })),
    botAvatar: vi.fn(async () => null),
    ...api
  } as unknown as NissoApi
  const nav = { route: 'home' as const, navigate: vi.fn(), openSession: vi.fn(), openBot() {}, openFile() {}, consumeReveal() {} }
  const onSelect = vi.fn()
  const host = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
  const home = (
    <NavProvider value={nav}>
      <PaneHostProvider value={host}>
        <Home items={items} onSelect={onSelect} />
      </PaneHostProvider>
    </NavProvider>
  )
  render(lang ? <I18nProvider lang={lang}>{home}</I18nProvider> : home)
  return { nav, onSelect }
}

test('greets the owner by name', async () => {
  mount()
  expect(await screen.findByRole('heading', { level: 1, name: /Anna$/ })).toBeInTheDocument()
})

const write = async (text: string) => userEvent.type(screen.getByRole('textbox', { name: 'A task for the team' }), text)

test('a task goes to the orchestrator by default, the message already sent', async () => {
  const { nav } = mount()
  expect(await screen.findByRole('button', { name: 'Who gets the task: Nisso' })).toBeInTheDocument()
  await write('Make the supplier overview{Enter}')
  await waitFor(() => expect(nav.openSession).toHaveBeenCalledWith('', 'default', 'Make the supplier overview', true, {}))
})

test('a task goes to the primary bot, which is first in the list; another pick holds and is not stored', async () => {
  const setAppPrefs = vi.fn()
  const asked: ((p: unknown) => void)[] = []
  const tell = (p: unknown) => asked.forEach((r) => r(p))
  const { nav } = mount([], { getAppPrefs: vi.fn(() => new Promise((r) => asked.push(r))), setAppPrefs })
  await act(async () => tell({ primaryBot: 'writer' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Who gets the task: Writer' }))
  const rows = within(await screen.findByRole('dialog', { name: /./ })).getAllByRole('button')
  expect(rows[0]).toHaveTextContent('Writer')
  await userEvent.click(rows[1])
  await write('Hello{Enter}')
  await waitFor(() => expect(nav.openSession).toHaveBeenCalledWith('', 'default', 'Hello', true, {}))
  expect(setAppPrefs).not.toHaveBeenCalled()
})

test('a pick made before the primary bot is known stays', async () => {
  const asked: ((p: unknown) => void)[] = []
  const tell = (p: unknown) => asked.forEach((r) => r(p))
  mount([], { getAppPrefs: vi.fn(() => new Promise((r) => asked.push(r))) })
  await userEvent.click(await screen.findByRole('button', { name: /Who gets the task/ }))
  await userEvent.click(await screen.findByRole('button', { name: /^Nisso/ }))
  await act(async () => tell({ primaryBot: 'writer' }))
  expect(screen.getByRole('button', { name: 'Who gets the task: Nisso' })).toBeInTheDocument()
})

test('another bot can be picked, and the typed text stays', async () => {
  const { nav } = mount()
  await write('Write it')
  await userEvent.click(screen.getByRole('button', { name: /Who gets the task/ }))
  await userEvent.click(await screen.findByRole('button', { name: /^Writer/ }))
  expect(screen.getByRole('button', { name: 'Who gets the task: Writer' })).toBeInTheDocument()
  await write('{Enter}')
  await waitFor(() => expect(nav.openSession).toHaveBeenCalledWith('', 'writer', 'Write it', true, {}))
})

test('the composer has the chat\'s model picker and attachments, and hands the files over', async () => {
  const { nav } = mount([], {
    adminModelInfo: vi.fn(async () => ({ model: 'opus', provider: 'anthropic', effectiveContextLength: 200000, effort: 'medium' })),
    adminModelOptions: vi.fn(async () => ({ provider: 'anthropic', model: 'opus', providers: [{ slug: 'anthropic', name: 'Anthropic', models: ['opus', 'haiku'], isCurrent: true }] })),
    chatUploadFile: vi.fn(async () => ({ path: '/up/a.txt', size: 1 }))
  })
  expect(await screen.findByRole('combobox', { name: /^Model: opus/ })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Attach a file' })).toBeInTheDocument()
  await userEvent.upload(document.querySelector<HTMLInputElement>('input[type=file]')!, new File(['x'], 'a.txt'))
  await waitFor(() => expect(document.querySelector('.composer-chip:not(.busy)')).not.toBeNull())
  await userEvent.click(screen.getByRole('button', { name: 'Send' }))
  expect(nav.openSession).toHaveBeenCalledWith('', 'default', '', true, { files: [{ name: 'a.txt', path: '/up/a.txt' }] })
})

test('a model picked for one bot does not go to the primary one that is known later', async () => {
  const asked: ((p: unknown) => void)[] = []
  const { nav } = mount([], {
    getAppPrefs: vi.fn(() => new Promise((r) => asked.push(r))),
    adminModelInfo: vi.fn(async () => ({ model: 'opus', provider: 'anthropic', effectiveContextLength: 200000, effort: 'medium' })),
    adminModelOptions: vi.fn(async () => ({ provider: 'anthropic', model: 'opus', providers: [{ slug: 'anthropic', name: 'Anthropic', models: ['opus', 'haiku'], isCurrent: true }] }))
  })
  await userEvent.click(await screen.findByRole('combobox', { name: /^Model: opus/ }))
  await userEvent.click(await screen.findByRole('option', { name: /haiku/ }))
  expect(await screen.findByRole('combobox', { name: /^Model: haiku/ })).toBeInTheDocument()
  await act(async () => asked.forEach((r) => r({ primaryBot: 'writer' })))
  await write('Hello{Enter}')
  await waitFor(() => expect(nav.openSession).toHaveBeenCalledWith('', 'writer', 'Hello', true, {}))
})

test('an engine command is handed over as a command', async () => {
  const { nav } = mount([], { chatCommands: vi.fn(async () => [{ name: 'status', description: 'Status', category: 'info', kind: 'command', takesArg: false }]) })
  await write('/stat')
  await userEvent.click(await screen.findByText('/status'))
  await waitFor(() => expect(nav.openSession).toHaveBeenCalledWith('', 'default', '/status', true, { command: true }))
})

test('recent conversations: a few at first, more when opened, a row opens its conversation', async () => {
  const { nav } = mount([], { sessions: vi.fn(async () => Array.from({ length: 7 }, (_, i) => ({ id: `s${i}`, title: `Conversation ${i}`, preview: null, lastActive: nowS() - i, source: 'desktop', profile: 'writer' }))) })
  const card = await screen.findByRole('region', { name: 'Recent conversations' })
  expect(within(card).getAllByRole('listitem')).toHaveLength(4)
  await userEvent.click(within(card).getByRole('button', { name: 'Show more' }))
  expect(within(card).getAllByRole('listitem')).toHaveLength(7)
  await userEvent.click(within(card).getByRole('button', { name: /Conversation 6/ }))
  expect(nav.openSession).toHaveBeenCalledWith('s6', 'writer')
  await userEvent.click(within(card).getByRole('button', { name: 'Show less' }))
  expect(within(card).getAllByRole('listitem')).toHaveLength(4)
})

test('Needs you lists the to-dos; Look opens the item in the inbox', async () => {
  const items: InboxItem[] = [{ key: 'kanban:main:t1', kind: 'approval', title: 'Shall I send the answer?', who: 'writer', taskId: 't1', at: nowS() - 60 }]
  const { nav, onSelect } = mount(items)
  const card = screen.getByRole('region', { name: 'Waiting on you' })
  expect(within(card).getByText('Shall I send the answer?')).toBeInTheDocument()
  await userEvent.click(within(card).getByRole('button', { name: 'Review' }))
  expect(onSelect).toHaveBeenCalledWith('kanban:main:t1')
  expect(nav.navigate).toHaveBeenCalledWith('inbox')
})

test('Done shows what the bots reported in the last hours', async () => {
  const items: InboxItem[] = [{ key: 'chat:x:1', kind: 'skill', title: 'report', who: 'writer', at: nowS() - 600, skill: { name: 'report', action: 'created' } }]
  mount(items)
  const card = screen.getByRole('region', { name: 'Done' })
  expect(within(card).getByText('report')).toBeInTheDocument()
  expect(within(card).getByText('1 done')).toBeInTheDocument()
})

describe('scheduled runs under Done', () => {
  const at = (h: number, m: number) => Math.floor(new Date(2026, 11, 9, h, m).getTime() / 1000)
  const runs = {
    cronJobs: vi.fn(async () => [{ id: 'j1', name: 'Morning report', profile: 'writer', enabled: true }]),
    cronRuns: vi.fn(async () => [
      { id: 'r1', source: 'cron', title: 'x', preview: 'Fresh', started_at: at(13, 0), ended_at: at(13, 5) },
      { id: 'r2', source: 'cron', title: 'x', preview: 'From yesterday', started_at: at(13, 0) - 86400, ended_at: at(13, 5) - 86400 }
    ])
  }
  beforeEach(() => {
    clearRunsCache()
    vi.useFakeTimers({ toFake: ['Date'], now: at(15, 30) * 1000 })
  })
  afterEach(() => {
    vi.useRealTimers()
    createI18n('en')
  })

  test('only the last hours count, with the time they finished', async () => {
    mount([], runs)
    const card = screen.getByRole('region', { name: 'Done' })
    expect(await within(card).findByText('Fresh')).toBeInTheDocument()
    expect(within(card).getByText('01:05 PM')).toBeInTheDocument()
    expect(within(card).queryByText('From yesterday')).toBeNull()
    expect(within(card).getByText('1 done')).toBeInTheDocument()
  })

  test('the times follow the language of the app', async () => {
    const waiting: InboxItem = { key: 'kanban:main:t1', kind: 'approval', title: 'Send it?', who: 'writer', taskId: 't1', at: at(14, 20) }
    mount([waiting], runs, 'hu')
    expect(await screen.findByText('13:05')).toBeInTheDocument()
    expect(screen.getByText(/14:20$/)).toBeInTheDocument()
  })
})

test('empty states, and no bot office any more', async () => {
  mount()
  expect(await screen.findByText('Nothing is waiting on you.')).toBeInTheDocument()
  expect(screen.getByText('Nothing finished in the last hours yet.')).toBeInTheDocument()
  expect(screen.queryByText(/Bot office/i)).toBeNull()
})

test('on the phone, what waits comes before the recent conversations, and its row is one button that only opens the item', async () => {
  const flag = window as unknown as { __NISSO_MOBILE__?: boolean }
  flag.__NISSO_MOBILE__ = true
  try {
    const item: InboxItem = { key: 'kanban:main:t1', kind: 'approval', title: 'Check the report', who: 'writer', board: 'main', taskId: 't1', at: nowS() - 60 }
    const { nav, onSelect } = mount([item])
    await screen.findByRole('region', { name: 'Recent conversations' })
    expect(screen.getAllByRole('region').map((r) => r.querySelector('h2')?.textContent)).toEqual(['Waiting on you', 'Recent conversations', 'Done'])
    expect(screen.queryByRole('button', { name: 'Review' })).toBeNull()
    const row = screen.getByRole('button', { name: /Check the report/ })
    expect(row).toHaveClass('ht-wait-open')
    expect(row.querySelector('button')).toBeNull()
    await userEvent.click(row)
    expect(onSelect).toHaveBeenCalledWith('kanban:main:t1')
    expect(nav.navigate).not.toHaveBeenCalled()
  } finally {
    delete flag.__NISSO_MOBILE__
  }
})

describe('projects', () => {
  const state = { projects: [project('p_1', 'Webshop', { board: 'main' }), project('p_2', 'Old one', { archived: true })], sessions: { 'writer/s1': 'p_1' }, jobs: { 'writer/j1': 'p_1' } }

  test('the composer hands over the project that was picked', async () => {
    const { nav } = mount([], projectsApi(state).api)
    await userEvent.click(await screen.findByRole('button', { name: 'Project: No project' }))
    expect(screen.queryByRole('menuitemradio', { name: 'Old one' })).toBeNull()
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'Webshop' }))
    await write('Write it{Enter}')
    await waitFor(() => expect(nav.openSession).toHaveBeenCalledWith('', 'default', 'Write it', true, { project: 'p_1' }))
  })

  test('the rows say their project', async () => {
    clearRunsCache()
    const items: InboxItem[] = [
      { key: 'kanban:main:t1', kind: 'approval', title: 'Send it?', who: 'writer', board: 'main', taskId: 't1', at: nowS() - 60 },
      { key: 'kanban:other:t1', kind: 'done', title: 'Another board', who: 'writer', board: 'other', taskId: 't1', at: nowS() - 60 }
    ]
    const run = { id: 'r1', source: 'cron', title: 'x', preview: 'Fresh', started_at: nowS() - 60, ended_at: nowS() - 30 }
    mount(items, { ...projectsApi(state).api, cronJobs: vi.fn(async () => [{ id: 'j1', name: 'Morning report', profile: 'writer', enabled: true }]), cronRuns: vi.fn(async () => [run]) })
    const tagIn = async (region: string, text: string) => {
      const li = (await within(await screen.findByRole('region', { name: region })).findByText(text)).closest('li')!
      return li.querySelector('.pj-tag')?.textContent ?? null
    }
    expect(await tagIn('Recent conversations', 'A weekly report')).toBe('Webshop')
    expect(await tagIn('Waiting on you', 'Send it?')).toBe('Webshop')
    expect(await tagIn('Done', 'Morning report')).toBe('Webshop')
    expect(await tagIn('Done', 'Another board')).toBeNull()
  })

  test('nothing of projects while the feature is off', async () => {
    mount([], projectsApi({ enabled: false }).api)
    await screen.findByText('A weekly report')
    expect(screen.queryByRole('button', { name: /^Project/ })).toBeNull()
    expect(document.querySelector('.pj-tag, .has-projects')).toBeNull()
  })
})
