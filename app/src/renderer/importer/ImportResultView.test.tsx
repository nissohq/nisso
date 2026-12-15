import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ImportResult } from '../../shared/importer'
import { ImportResultView } from './ImportResultView'
import { mockImportApi, resultOf } from './testApi'

beforeEach(() => void mockImportApi())

const show = (r: ImportResult | null, p: object = {}) => render(<ImportResultView result={r} {...p} />)

it('the result lists every skipped item with its reason in words', async () => {
  show(
    resultOf({
      done: { agents: 0, skills: 4, mcp: 2, schedules: 3, telegram: 1, memories: 1200, conversations: 80 },
      skipped: [
        { phase: 'skills', name: 'invoicer', reason: 'exists' },
        { phase: 'mcp', name: 'crm', reason: 'needsKeys', missing: ['env.CRM_TOKEN', 'args.1'] },
        { phase: 'memories', name: 'archive-team', reason: 'elsewhere' },
        { phase: 'schedules', name: 'Morning mail', reason: 'filtered' },
        { phase: 'conversations', name: 'Old plan', reason: 'unreadable' },
        { phase: 'conversations', name: 'Long talk', reason: 'tooBig', count: 3 },
        { phase: 'telegram', name: 'discord', reason: 'setUpAgain' }
      ]
    })
  )
  for (const t of ['Skills: Already here.', 'MCP servers: It arrived switched off, because a key is missing.', /on another computer/, /a one-time job/, 'Conversations: It could not be read.', /some of its messages were too big/, /set this up again/]) expect(screen.getByText(t)).toBeInTheDocument()
  for (const t of [/invoicer/, /crm \(missing: CRM_TOKEN, start value no\. 2\)/, /archive-team/, /Morning mail/, /Old plan/, /Long talk/, /Discord/]) expect(screen.getByText(t)).toBeInTheDocument()
})

it('memories were handed over, not "stored", and only Hindsight works on them afterwards', async () => {
  const { unmount } = show(resultOf({ done: { memories: 1200 } }))
  expect(screen.getAllByText(/memories handed over/).length).toBeGreaterThan(0)
  await act(async () => {})
  expect(screen.queryByText(/works through what it was given/)).toBeNull()
  unmount()
  mockImportApi({ extra: { engineInfo: async () => ({ memoryBackend: 'hindsight' }) } })
  show(resultOf({ done: { memories: 1200 } }))
  expect(await screen.findByText(/works through what it was given/)).toBeInTheDocument()
})

it('what the bot had of its own is not called "already here", and counts as left out', () => {
  show(
    resultOf({
      done: { mcp: 1 },
      skipped: [
        { phase: 'mcp', name: 'files', reason: 'ownKept' },
        { phase: 'schedules', name: 'Morning mail (a.sh)', reason: 'ownKept' },
        { phase: 'telegram', name: 'Telegram', reason: 'ownKept' },
        { phase: 'memories', name: 'MEMORY.md', reason: 'ownKept' },
        { phase: 'skills', name: 'notes', reason: 'exists' }
      ]
    })
  )
  for (const phase of ['MCP servers', 'Scheduled jobs', 'Telegram and other channels', 'Memories']) expect(screen.getByText(`${phase}: The bot already had its own, so the old one was not brought.`)).toBeInTheDocument()
  expect(screen.getAllByText(/Morning mail/)).toHaveLength(1)
  expect(screen.getByText('1 MCP server · left out or incomplete: 4')).toBeInTheDocument()
})

it('an old personality is something that came', () => {
  show(resultOf({ done: { agents: 0 }, persona: true }))
  expect(screen.getByText('its old personality')).toBeInTheDocument()
  expect(screen.queryByText(/Nothing new/)).toBeNull()
})

it('a server without its key: how to bring the key, or that there is none to bring', () => {
  const skipped = [{ phase: 'mcp' as const, name: 'crm', reason: 'needsKeys' as const, missing: ['env.CRM_TOKEN'] }]
  const agents = [{ done: { mcp: 2 }, skipped }, { id: 'dev', name: 'Developer', done: { mcp: 1 }, skipped }]
  const { rerender } = show(resultOf(...agents))
  const todo = screen.getByRole('region', { name: 'Left for you to do' })
  expect(todo).toHaveTextContent('2 MCP servers arrived switched off, without their key (Office Anna, Developer). To bring the key too, start the import again and tick "Bring MCP and Telegram keys too".')
  rerender(<ImportResultView result={{ ...resultOf(...agents), keys: true }} />)
  expect(todo).toHaveTextContent(/2 MCP servers arrived switched off, without their key \(Office Anna, Developer\).*old assistant does not have the key either/)
  expect(todo).not.toHaveTextContent('and tick')
})

it('says what the user has to switch on', () => {
  show(
    resultOf({
      done: { schedules: 3, telegram: 1, mcp: 2 },
      skipped: [{ phase: 'mcp', name: 'crm', reason: 'needsKeys', missing: ['env.CRM_TOKEN'] }],
      warnings: [{ phase: 'schedules', name: 'Morning mail', code: 'notPaused' }]
    })
  )
  const todo = screen.getByRole('region', { name: 'Left for you to do' })
  // The one that may run did not arrive paused, and is not in `done`.
  expect(todo).toHaveTextContent('3 scheduled jobs arrived paused')
  expect(todo).toHaveTextContent('Resume')
  expect(todo).toHaveTextContent('1 scheduled job could not be switched off')
  expect(todo).toHaveTextContent('Telegram arrived switched off: Office Anna')
  expect(todo).toHaveTextContent('1 MCP server arrived switched off, without its key')
})

it('a phase that broke off is named in words, and so are agents without a bot', () => {
  show(
    resultOf(
      { done: { conversations: 5 }, skipped: [{ phase: 'conversations', name: 'conversations', reason: 'failed' }] },
      { id: 'dev', name: 'Developer', bot: null, skipped: [{ phase: 'agents', name: 'Developer', reason: 'failed' }] }
    )
  )
  expect(screen.getByText(/Conversations: This part broke off/)).toBeInTheDocument()
  expect(screen.getByText(/The bot could not be created/)).toBeInTheDocument()
  expect(screen.getByText(/No bot was made from it/)).toBeInTheDocument()
  expect(screen.queryByText('conversations')).toBeNull()
  expect(document.body.textContent).not.toMatch(/failed/)
})

it('warnings say what is different, with the name it is about', () => {
  show(
    resultOf({
      done: { skills: 3 },
      warnings: [
        { phase: 'skills', name: 'notes', code: 'renamed', detail: 'notes-2' },
        { phase: 'schedules', name: 'Morning mail', code: 'fieldsDropped', detail: 'workdir,deliver,brand_new' },
        { phase: 'agents', name: 'Office Anna', code: 'toolset', detail: 'web' },
        { phase: 'agents', name: 'Office Anna', code: 'toolset', detail: 'homeassistant_x' },
        { phase: 'agents', name: 'Office Anna', code: 'mcpLimit', detail: 'crm' }
      ]
    })
  )
  expect(screen.getByText(/notes, now called notes-2/)).toBeInTheDocument()
  expect(screen.getByText(/working folder, where to send the result, another setting/)).toBeInTheDocument()
  expect(screen.getByText(/Web search/)).toBeInTheDocument()
  expect(document.body.textContent).not.toMatch(/brand_new|toolset|workdir|mcpLimit|homeassistant/)
})

it('codes that this version does not know get a general text', () => {
  show(
    resultOf({
      skipped: [{ phase: 'skills', name: 'notes', reason: 'brandNewReason' as never }],
      warnings: [{ phase: 'skills', name: 'notes', code: 'brandNewCode' as never, detail: 'raw_detail' }]
    })
  )
  expect(screen.getByText('Skills: It did not come over.')).toBeInTheDocument()
  expect(screen.getByText(/It is worth a look/)).toBeInTheDocument()
  expect(document.body.textContent).not.toMatch(/brandNew|raw_detail/)
})

it('thousands of rows are one line each reason, and unfold in parts', async () => {
  const skipped = Array.from({ length: 5000 }, (_, i) => ({ phase: 'conversations' as const, name: `Talk ${i}`, reason: 'exists' as const }))
  show(resultOf({ skipped: [...skipped, { phase: 'conversations', name: 'conversations', reason: 'exists', count: 1000 }] }))
  expect(screen.queryByText('Talk 7')).toBeNull()
  expect(document.querySelectorAll('*').length).toBeLessThan(120)
  const line = screen.getByText('Conversations: Already here.').closest('li')!
  expect(line.textContent).toMatch(/6\D?000/)
  await userEvent.click(screen.getByRole('button', { name: 'Details: Conversations: Already here.' }))
  expect(screen.getByText('Talk 7')).toBeInTheDocument()
  expect(line.querySelectorAll('li').length).toBeLessThanOrEqual(50)
  await userEvent.click(screen.getByRole('button', { name: / more$/ }))
  expect(line.querySelectorAll('li').length).toBeGreaterThan(50)
  expect(line.querySelectorAll('li').length).toBeLessThan(400)
})

it('before any import, and while one goes on, it says so', () => {
  const { rerender } = show(null)
  expect(screen.getByText('You have not brought anything over yet.')).toBeInTheDocument()
  rerender(<ImportResultView result={resultOf({ bot: null })} running />)
  expect(screen.getByText(/can still grow/)).toBeInTheDocument()
  // Not made YET is not "not made".
  expect(screen.queryByText(/No bot was made from it/)).toBeNull()
})

it('tasks: how many came, what to do with the open ones, and what stayed behind', async () => {
  show(
    resultOf({
      done: { tasks: 40 },
      skipped: [
        { phase: 'tasks', name: 'Shop', reason: 'unreadable' },
        { phase: 'tasks', name: 'Attic', reason: 'deletedHere' },
        { phase: 'tasks', name: 'tasks/files', reason: 'unreadable', count: 2 }
      ],
      warnings: [
        { phase: 'tasks', name: 'tasks', code: 'tasksPaused', count: 5 },
        { phase: 'tasks', name: 'tasks', code: 'unassigned', count: 1 }
      ]
    })
  )
  expect(screen.getByRole('region', { name: 'Left for you to do' })).toHaveTextContent('5 open tasks arrived paused.')
  expect(screen.getByText(/^40 tasks/)).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: /Tasks: It could not be read/ }))
  expect(screen.getByText('board: Shop')).toBeInTheDocument()
  expect(screen.getByText('files attached to tasks')).toBeInTheDocument()
  expect(screen.getByText('Tasks: You have archived this board here, so it was not brought back.')).toBeInTheDocument()
  expect(screen.getByText(/Their bot is not here/)).toBeInTheDocument()
  expect(screen.queryByText(/They arrived paused/)).toBeNull()
})
