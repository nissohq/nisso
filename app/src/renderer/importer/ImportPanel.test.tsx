import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { encodeError } from '../../shared/i18n/errors'
import type { ImportAgent, ImportHindsight, ImportState } from '../../shared/importer'
import { ImportPanel } from './ImportPanel'
import { resetImportStore } from './importStore'
import { agentOf, CLAW, devOf, IDLE, mockImportApi, OLD, pending, resultOf, stateOf } from './testApi'

beforeEach(() => {
  localStorage.clear()
  resetImportStore()
})

const refused = (code: string, params = {}) => new Error(encodeError(code, params))
const mount = (p: Partial<Parameters<typeof ImportPanel>[0]> = {}) => {
  const onStarted = vi.fn()
  return { onStarted, ...render(<ImportPanel onStarted={onStarted} {...p} />) }
}
const box = (name: string | RegExp) => screen.findByRole('checkbox', { name })
const fold = (name: string) => screen.findByRole('button', { name: `Details: ${name}` })
const rowOf = async (name: string) => (await fold(name)).closest('li')!
const start = () => screen.getByRole('button', { name: 'Bring over' })
const sent = (m: ReturnType<typeof mockImportApi>) => m.api.importStart.mock.calls[0][0]

it('agents show at once and counts fill in', async () => {
  const counts = pending<Record<string, ImportHindsight>>()
  const m = mockImportApi()
  m.api.importHindsight.mockReturnValue(counts.promise)
  mount()
  expect(await box('Office Anna')).toBeChecked()
  expect(await box('Developer')).toBeChecked()
  const row = (await box('Office Anna: Memories')).closest('.imp-part') as HTMLElement
  expect(row).toHaveTextContent('counting…')
  await act(async () => counts.resolve({ default: { state: 'ready', count: 1200 }, dev: { state: 'none', count: 0 } }))
  expect(row).not.toHaveTextContent('counting…')
  expect(row.textContent).toMatch(/1\D?212/)
})

it('everything that is safe is ticked, and the rest waits for the user', async () => {
  const m = mockImportApi()
  const { onStarted } = mount()
  for (const name of ['Skills', 'MCP servers', 'Memories', 'Conversations', 'Scheduled jobs']) expect(await box(`Office Anna: ${name}`)).toBeChecked()
  expect(await box(/old personality/)).not.toBeChecked()
  expect(await box(/Automatic runs too/)).not.toBeChecked()
  expect(await box(/Telegram keys too/)).not.toBeChecked()
  expect(screen.getByRole('radio', { name: /^all/ })).toBeChecked()
  // Said before anything comes: what arrives asleep.
  expect(screen.getByText(/they arrive paused/)).toBeInTheDocument()
  await userEvent.click(start())
  expect(sent(m)).toEqual({
    source: OLD,
    keys: false,
    agents: [
      { id: 'default', persona: false, skills: ['invoices', 'notes'], mcp: ['files', 'crm'], memories: true, conversations: 'all', automatic: false, schedules: true, tasks: false, telegram: false },
      { id: 'dev', persona: false, skills: ['invoices', 'notes'], mcp: ['files', 'crm'], memories: true, conversations: 'all', automatic: false, schedules: false, tasks: false, telegram: false }
    ]
  })
  await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1))
})

it('the main one is open at first, and a closed one says how much there is', async () => {
  const counts = pending<Record<string, ImportHindsight>>()
  const m = mockImportApi()
  m.api.importHindsight.mockReturnValue(counts.promise)
  mount()
  expect(await fold('Office Anna')).toHaveAttribute('aria-expanded', 'true')
  expect(await fold('Developer')).toHaveAttribute('aria-expanded', 'false')
  const dev = await rowOf('Developer')
  expect(dev).toHaveTextContent('2 skills · 2 MCP servers · 12 memories · 120 conversations · counting…')
  await act(async () => counts.resolve({ dev: { state: 'ready', count: 1228 } }))
  expect(dev.textContent).toMatch(/2 MCP servers · 1\D?240 memories · 120 conversations/)
  expect(dev).not.toHaveTextContent('counting…')
  // It is about what is ticked.
  await userEvent.click(await fold('Developer'))
  await userEvent.click(await box('Developer: Skills'))
  await userEvent.click(within(dev).getByRole('radio', { name: /last 90 days/ }))
  await userEvent.click(await fold('Developer'))
  expect(dev).not.toHaveTextContent('skill')
  expect(dev).toHaveTextContent('40 conversations')
})

it('an agent that has its bot from an earlier import goes into that one', async () => {
  mockImportApi({ agents: [agentOf({ hasBot: true }), devOf({ hasBot: true }), devOf({ id: 'ops', name: 'New' })] })
  mount()
  expect(await rowOf('Developer')).toHaveTextContent('Goes into the bot brought over earlier; its personality does not change.')
  expect(await rowOf('New')).toHaveTextContent('Becomes a new bot')
  expect(await rowOf('Office Anna')).toHaveTextContent('Goes into your current main assistant.')
})

it('looking again keeps the ticks of those that are still there', async () => {
  const m = mockImportApi()
  mount()
  await userEvent.click(await box('Developer'))
  await userEvent.click(screen.getByRole('button', { name: 'Choose: Skills, Office Anna' }))
  await userEvent.click(screen.getByRole('checkbox', { name: 'Notes' }))
  await userEvent.click(await box(/Telegram keys too/))
  const skills = [...agentOf().skills, { id: 'new', name: 'Fresh', bundled: false }]
  m.api.importScan.mockRejectedValueOnce(refused('importer.timeout'))
  await userEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  m.api.importScan.mockResolvedValue([agentOf({ skills }), devOf(), devOf({ id: 'ops', name: 'New' })])
  await userEvent.click(await screen.findByRole('button', { name: 'Check again' }))
  expect(await box('New')).toBeChecked()
  expect(await box('Developer')).not.toBeChecked()
  expect(await box(/Telegram keys too/)).toBeChecked()
  await userEvent.click(start())
  expect(sent(m).agents[0].skills).toEqual(['invoices', 'new'])
})

it('the keys say what else comes with them', async () => {
  mockImportApi()
  mount()
  const hint = document.getElementById((await box(/Telegram keys too/)).getAttribute('aria-describedby')!)!
  expect(hint).toHaveTextContent(/Key files inside skills/)
  expect(hint).toHaveTextContent(/keys of scheduled jobs/)
  expect(hint).not.toHaveTextContent(/replace/)
})

it('unticking an agent removes it from the choice', async () => {
  const m = mockImportApi()
  mount()
  await userEvent.click(await box('Developer'))
  await userEvent.click(start())
  expect(sent(m).agents.map((a) => a.id)).toEqual(['default'])
})

it('with no agent ticked there is nothing to start', async () => {
  mockImportApi({ agents: [agentOf()] })
  mount()
  await userEvent.click(await box('Office Anna'))
  expect(start()).toBeDisabled()
  expect(screen.getByText('Tick at least one bot.')).toBeInTheDocument()
})

it('an agent whose bot was deleted here is listed unticked', async () => {
  mockImportApi({ agents: [agentOf(), devOf({ isGone: true })] })
  mount()
  expect(await box('Developer')).not.toBeChecked()
  expect(screen.getByText(/You deleted its bot here/)).toBeInTheDocument()
})

it('choosing single skills sends only those', async () => {
  const m = mockImportApi({ agents: [agentOf()] })
  mount()
  await fold('Office Anna')
  await userEvent.click(screen.getByRole('button', { name: 'Choose: Skills, Office Anna' }))
  const list = screen.getByRole('group', { name: 'Choose: Skills, Office Anna' })
  // What ships with the app anyway is not offered.
  expect(within(list).queryByText('Built-in')).toBeNull()
  await userEvent.click(within(list).getByRole('checkbox', { name: 'Notes' }))
  expect(await box('Office Anna: Skills')).toBePartiallyChecked()
  expect(await box('Office Anna')).toBePartiallyChecked()
  await userEvent.click(start())
  expect(sent(m).agents[0].skills).toEqual(['invoices'])
})

it('Telegram is disabled until the keys tick', async () => {
  const m = mockImportApi({ agents: [agentOf()] })
  mount()
  const telegram = await box('Office Anna: Telegram')
  expect(telegram).toBeDisabled()
  expect(screen.getByText(/needs the keys below/)).toBeInTheDocument()
  await userEvent.click(await box(/Telegram keys too/))
  expect(telegram).toBeEnabled()
  expect(telegram).not.toBeChecked()
  await userEvent.click(telegram)
  expect(screen.getByText(/^arrives switched off/)).toBeInTheDocument()
  // Without the keys it cannot come, so the tick goes with them.
  await userEvent.click(await box(/Telegram keys too/))
  expect(telegram).not.toBeChecked()
  await userEvent.click(await box(/Telegram keys too/))
  await userEvent.click(telegram)
  await userEvent.click(start())
  expect(sent(m)).toMatchObject({ keys: true, agents: [{ telegram: true }] })
})

it('offline Hindsight shows "Check again"', async () => {
  const m = mockImportApi({ agents: [agentOf()], hindsight: { default: { state: 'offline', count: 0 } } })
  mount()
  expect(await screen.findByText(/Hindsight is not running/)).toBeInTheDocument()
  m.api.importHindsight.mockResolvedValue({ default: { state: 'ready', count: 5 } })
  await userEvent.click(screen.getByRole('button', { name: 'Check again' }))
  await waitFor(() => expect(screen.queryByText(/Hindsight is not running/)).toBeNull())
  expect(m.api.importHindsight).toHaveBeenCalledTimes(2)
  expect(m.api.importScan).toHaveBeenCalledTimes(1)
})

it.each([['elsewhere', /are on another computer/], ['unreadable', /could not be read/]] as const)('Hindsight that is %s is said without a useless retry', async (state, text) => {
  mockImportApi({ agents: [agentOf()], hindsight: { default: { state, count: 0 } } })
  mount()
  expect(await screen.findByText(text)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull()
})

it('an unreadable part says so and the rest can be chosen', async () => {
  const m = mockImportApi({ agents: [agentOf({ problems: ['skills', 'some_new_part'], skills: [], sessionsError: 'newerVersion', sessions: { people: 0, automatic: 0, people90d: 0 } })] })
  mount()
  await fold('Office Anna')
  expect(screen.getByText(/Some of it could not be read: skills, another part/)).toBeInTheDocument()
  expect(screen.getByText(/Its conversations can't come over/)).toBeInTheDocument()
  expect(screen.queryByRole('checkbox', { name: 'Office Anna: Skills' })).toBeNull()
  await userEvent.click(start())
  expect(sent(m).agents[0]).toMatchObject({ memories: true, conversations: 'none', skills: [] })
})

it('the conversations can be the last 90 days, with the automatic ones', async () => {
  const m = mockImportApi({ agents: [agentOf()] })
  mount()
  expect((await box(/Automatic runs too/)).closest('label')).toHaveTextContent('30')
  await userEvent.click(screen.getByRole('radio', { name: /last 90 days/ }))
  // How many of them are that new is not known.
  expect((await box(/Automatic runs too/)).closest('label')).not.toHaveTextContent('30')
  await userEvent.click(await box(/Automatic runs too/))
  await userEvent.click(start())
  expect(sent(m).agents[0]).toMatchObject({ conversations: '90d', automatic: true })
})

it('schedules of OpenClaw are only listed, and that is said', async () => {
  const m = mockImportApi({ sources: [CLAW], agents: [agentOf()] })
  mount()
  await fold('Office Anna')
  expect(screen.queryByRole('checkbox', { name: 'Office Anna: Scheduled jobs' })).toBeNull()
  expect(screen.getByText(/They can't be brought over from here/)).toBeInTheDocument()
  await userEvent.click(start())
  expect(sent(m).agents[0].schedules).toBe(true)
})

it('the main one of OpenClaw with nothing ticked has nothing to bring', async () => {
  mockImportApi({ sources: [CLAW], agents: [agentOf()] })
  mount()
  for (const part of ['Skills', 'MCP servers', 'Memories', 'Conversations']) await userEvent.click(await box(`Office Anna: ${part}`))
  expect(await box('Office Anna')).not.toBeChecked()
  expect(start()).toBeDisabled()
})

it('Skip moves on and writes nothing', async () => {
  const m = mockImportApi()
  const onSkip = vi.fn()
  const { onStarted } = mount({ onSkip })
  await userEvent.click(await screen.findByRole('button', { name: 'Skip' }))
  expect(onSkip).toHaveBeenCalledTimes(1)
  expect(onStarted).not.toHaveBeenCalled()
  expect(m.api.importStart).not.toHaveBeenCalled()
})

it('a double click on "Bring over" starts once', async () => {
  const m = mockImportApi()
  const begun = pending<ImportState>()
  m.api.importStart.mockReturnValue(begun.promise)
  const { onStarted } = mount()
  await box('Developer')
  const b = start()
  act(() => {
    b.click()
    b.click()
  })
  expect(await screen.findByText('Getting ready…')).toBeInTheDocument()
  expect(m.api.importStart).toHaveBeenCalledTimes(1)
  expect(onStarted).not.toHaveBeenCalled()
  await act(async () => begun.resolve(stateOf()))
  await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1))
})

it('closed and opened again during the scan, it waits for the same one and keeps what was chosen', async () => {
  const scan = pending<ImportAgent[]>()
  const m = mockImportApi()
  m.api.importScan.mockReturnValue(scan.promise)
  const first = mount()
  expect(await screen.findByText(/Looking at what is in it/)).toBeInTheDocument()
  first.unmount()
  const second = mount()
  await act(async () => scan.resolve([agentOf(), devOf()]))
  await userEvent.click(await box('Developer'))
  second.unmount()
  mount()
  expect(await box('Developer')).not.toBeChecked()
  expect(m.api.importScan).toHaveBeenCalledTimes(1)
})

it('opened while a run goes on, it shows that run and not a second choice', async () => {
  const m = mockImportApi({ state: stateOf() })
  mount()
  expect(await screen.findByText('Bringing over conversations: Office Anna')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Bring over' })).toBeNull()
  expect(m.api.importStart).not.toHaveBeenCalled()
})

it('closed while the start is under way, it does not report to a step that is gone', async () => {
  const m = mockImportApi()
  const begun = pending<ImportState>()
  m.api.importStart.mockReturnValue(begun.promise)
  const { onStarted, unmount } = mount()
  await box('Developer')
  await userEvent.click(start())
  unmount()
  const again = mount()
  await act(async () => begun.resolve(stateOf()))
  expect(onStarted).not.toHaveBeenCalled()
  expect(again.onStarted).toHaveBeenCalledTimes(1)
})

it('a start that is refused says why and keeps the choice', async () => {
  const m = mockImportApi()
  m.api.importStart.mockRejectedValue(refused('importer.noSpace', { gb: 4 }))
  const { onStarted } = mount()
  await userEvent.click(await box('Developer'))
  await userEvent.click(start())
  expect((await screen.findByRole('alert')).textContent).toMatch(/4/)
  expect(await box('Developer')).not.toBeChecked()
  expect(start()).toBeEnabled()
  expect(onStarted).not.toHaveBeenCalled()
})

it('where nothing can be brought over, the reason stands there instead of an empty screen', async () => {
  const m = mockImportApi()
  m.api.importSources.mockRejectedValue(refused('importer.notHome'))
  mount({ canPick: true })
  expect(await screen.findByRole('alert')).not.toBeEmptyDOMElement()
  expect(screen.queryByText(/We found no/)).toBeNull()
  for (const name of ['Choose folder…', 'Check again']) expect(screen.queryByRole('button', { name })).toBeNull()
})

it('a reason that passes can be looked at again', async () => {
  const m = mockImportApi()
  m.api.importSources.mockRejectedValueOnce(refused('importer.moving'))
  mount()
  expect(await screen.findByRole('alert')).toHaveTextContent(/being moved/)
  await userEvent.click(screen.getByRole('button', { name: 'Check again' }))
  expect(await box('Developer')).toBeChecked()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('an error without a text of ours never shows as it is', async () => {
  const m = mockImportApi()
  m.api.importScan.mockRejectedValue(refused('importer.somethingNew'))
  mount()
  const alert = await screen.findByRole('alert')
  expect(alert).not.toBeEmptyDOMElement()
  expect(alert.textContent).not.toMatch(/somethingNew|importer/)
})

it('a folder can be chosen, and a cancelled dialog changes nothing', async () => {
  const m = mockImportApi({ sources: [] })
  mount({ canPick: true })
  expect(await screen.findByText(/We found no earlier assistant in the usual place/)).toBeInTheDocument()
  const button = screen.getByRole('button', { name: 'Choose folder…' })
  await userEvent.click(button)
  expect(m.api.importScan).not.toHaveBeenCalled()
  m.api.importPickFolder.mockRejectedValueOnce(refused('importer.notSource'))
  await userEvent.click(button)
  expect(await screen.findByRole('alert')).not.toBeEmptyDOMElement()
  m.api.importPickFolder.mockResolvedValue(CLAW)
  await userEvent.click(button)
  expect(await box('Office Anna')).toBeChecked()
  expect(m.api.importScan).toHaveBeenCalledWith(CLAW)
  expect(screen.queryByRole('alert')).toBeNull()
})

it('another source is scanned when it is chosen, and a late answer of the first one is dropped', async () => {
  const slow = pending<ImportAgent[]>()
  const m = mockImportApi({ sources: [OLD, CLAW] })
  m.api.importScan.mockImplementation((s) => (s.kind === 'hermes' ? slow.promise : Promise.resolve([agentOf({ name: 'Crab' })])))
  mount()
  expect(await screen.findByRole('radio', { name: /Hermes/ })).toBeChecked()
  await userEvent.click(screen.getByRole('radio', { name: /OpenClaw/ }))
  expect(await box('Crab')).toBeChecked()
  await act(async () => slow.resolve([agentOf({ name: 'Came late' })]))
  expect(screen.queryByText('Came late')).toBeNull()
  // Each source says how many agents it holds once that is known.
  expect(screen.getByRole('radio', { name: /OpenClaw/ }).closest('label')).toHaveTextContent('1 bot')
})

it('after one source finishes the other is offered', async () => {
  const m = mockImportApi({ sources: [OLD, CLAW] })
  mount()
  await box('Developer')
  await userEvent.click(start())
  act(() => m.push({ ...IDLE, status: 'done', result: resultOf({ done: { skills: 2 } }) }))
  expect(await screen.findByText('The import is done.')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Bring over from OpenClaw too' }))
  expect(await screen.findByRole('radio', { name: /OpenClaw/ })).toBeChecked()
  expect(m.api.importScan).toHaveBeenLastCalledWith(CLAW)
})

it('a run stopped while it was still preparing brings the choice back, without an error', async () => {
  const m = mockImportApi()
  const begun = pending<ImportState>()
  m.api.importStart.mockReturnValue(begun.promise)
  m.api.importCancel.mockImplementation(async () => (begun.reject(refused('importer.cancelled')), IDLE))
  mount()
  await box('Developer')
  await userEvent.click(start())
  await userEvent.click(await screen.findByRole('button', { name: 'Stop' }))
  await userEvent.click(screen.getByRole('button', { name: 'Yes' }))
  expect(await box('Developer')).toBeChecked()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('says what the memory choice means for the memories', async () => {
  mockImportApi()
  const { unmount } = mount({ memory: 'none' })
  expect(await screen.findByText(/You chose no memory/)).toBeInTheDocument()
  unmount()
  mount({ memory: 'hindsight' })
  expect(await screen.findByText(/counts towards your model's usage/)).toBeInTheDocument()
})

it.each([
  ['nothing of it came', { agents: 0 }, false],
  ['a part of it came', { agents: 0, skills: 2 }, true]
] as const)('a stopped run is "already brought over" only when something came (%s)', async (_what, done, isBrought) => {
  const m = mockImportApi({ sources: [OLD, CLAW] })
  mount()
  await box('Developer')
  await userEvent.click(start())
  act(() => m.push({ ...IDLE, status: 'cancelled', result: resultOf({ done }) }))
  await userEvent.click(await screen.findByRole('button', { name: isBrought ? /OpenClaw/ : /Hermes/ }))
  await box('Developer')
  expect(screen.queryAllByText(/already brought over/)).toHaveLength(isBrought ? 1 : 0)
})

it('says before the start that the memories need a newer engine, and lets the rest come', async () => {
  mockImportApi({ agents: [agentOf({ isMemoryTooOld: true })] })
  const { unmount } = mount({ memory: 'nisso' })
  expect(await screen.findByText(/^Memories cannot come over now: the engine has to be updated first\./)).toBeInTheDocument()
  expect(start()).toBeEnabled()
  unmount()
  mount({ memory: 'hindsight' }) // that memory takes them by itself
  await box('Office Anna')
  expect(screen.queryByText(/engine has to be updated/)).toBeNull()
})

it('says that new messages of conversations that are here already do not come with another import', async () => {
  mockImportApi({ agents: [agentOf({ hasBot: true })] })
  const { unmount } = mount()
  expect(await screen.findByText('You brought things over from here before. New messages written since then in conversations that came over already will not come.')).toBeInTheDocument()
  unmount()
  resetImportStore()
  mockImportApi()
  mount()
  await box('Office Anna')
  expect(screen.queryByText(/You brought things over from here/)).toBeNull()
})

it('the tasks of all boards are one tick of the main agent, and can be left out', async () => {
  const m = mockImportApi({ agents: [agentOf({ tasks: 40 }), devOf()] })
  mount()
  const tasks = await box('Office Anna: Tasks')
  expect(tasks).toBeChecked()
  expect(await rowOf('Office Anna')).toHaveTextContent('those of the other bots too; open ones arrive paused')
  await userEvent.click(tasks)
  await userEvent.click(start())
  expect(sent(m).agents.map((a) => a.tasks)).toEqual([false, false])
})

it('tasks that are ticked are brought', async () => {
  const m = mockImportApi({ agents: [agentOf({ tasks: 40 }), devOf()] })
  mount()
  await box('Office Anna: Tasks')
  await userEvent.click(start())
  expect(sent(m).agents.map((a) => a.tasks)).toEqual([true, false])
})
