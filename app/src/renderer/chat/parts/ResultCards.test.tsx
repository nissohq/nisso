import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { StoredRow } from '../../../shared/chat'
import type { CronJob } from '../../../shared/cron'
import type { DocEntry } from '../../../shared/docs'
import type { NissoApi } from '../../../shared/ipc'
import { takeCronJob } from '../../cron/cronUtil'
import { project, projectsApi, proposal } from '../../projects/testApi'
import { NavProvider } from '../../shell/Nav'
import { PaneHostProvider } from '../../shell/PaneHost'
import { ChatView } from '../ChatView'
import { resultsOf } from '../results'
import { mockChatApi } from '../testApi'

const ROOT = '/Users/u/Documents/Nisso'
const TEXTS = `${ROOT}/webshop/texts.md`
const DOC = 'mcp__nisso__doc_write'
const doc = (path = TEXTS): string => JSON.stringify({ result: JSON.stringify({ ok: true, path }, null, 2) })
const job = (id = 'j1', name = 'Gift box stock'): string => JSON.stringify({ success: true, job_id: id, name, schedule: '0 8 * * 5', job: { job_id: id } }, null, 2)
type Call = [tool: string, args: object, result: string]

/** One answer with these calls. */
const rowsOf = (calls: Call[], at = 0): StoredRow[] => {
  const base = { tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_000 + at }
  const id = (i: number) => `c${at}_${i}`
  return [
    { ...base, id: at + 1, role: 'user', content: 'Go' },
    { ...base, id: at + 2, role: 'assistant', content: null, tool_calls: calls.map(([name, args], i) => ({ id: id(i), type: 'function', function: { name, arguments: JSON.stringify(args) } })) },
    ...calls.map(([name, , content], i) => ({ ...base, id: at + 3 + i, role: 'tool' as const, content, tool_name: name, tool_call_id: id(i) })),
    { ...base, id: at + 20, role: 'assistant', content: 'Written.' }
  ] as StoredRow[]
}
const entry = (path: string, title?: string): DocEntry => ({ name: path.split('/').pop()!, path, isDir: false, title }) as DocEntry
const JOB = { id: 'j1', name: 'Gift box stock', profile: 'neo', enabled: true, schedule: { kind: 'cron', expr: '0 8 * * 5', display: '0 8 * * 5' } } as CronJob
const IN_SHOP = { projects: [project('p_1', 'Webshop', { folder: 'webshop' })], jobs: { 'neo/j1': 'p_1' } }

async function mount(rows: StoredRow[], init: Parameters<typeof projectsApi>[0] = IN_SHOP, { files = [entry(TEXTS, 'Gift box texts')], jobs = [JOB], profile = 'neo' } = {}) {
  const chat = mockChatApi({ rows })
  const api = {
    docsPlaces: vi.fn(async () => [{ label: 'Nisso', path: ROOT }]),
    docsList: vi.fn(async (dir: string) => ({ entries: files.filter((f) => f.path.slice(0, f.path.lastIndexOf('/')) === dir) })),
    cronJobs: vi.fn(async () => jobs)
  }
  const projects = projectsApi(init)
  window.nisso = { ...chat.api, ...projects.api, bots: vi.fn(async () => []), ...api } as unknown as NissoApi
  const nav = { route: 'home' as const, navigate: vi.fn(), openSession() {}, openBot() {}, openFile: vi.fn(), consumeReveal() {} }
  const host = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
  const view = render(
    <NavProvider value={nav}>
      <PaneHostProvider value={host}>
        <ChatView storedId="s1" profile={profile} />
      </PaneHostProvider>
    </NavProvider>
  )
  await screen.findAllByText('Written.')
  await act(async () => {})
  return { api, nav, view, push: projects.push }
}
const cards = () => [...document.querySelectorAll('.pj-result')].map((c) => c.textContent)

test('a document is one card with its title and project, however often it was written, and opens', async () => {
  const { nav } = await mount(rowsOf([[DOC, { path: TEXTS }, doc()], ['mcp__nisso__doc_append', { path: '~/Documents/Nisso/webshop/texts.md' }, doc()]]))
  const card = within(await screen.findByRole('group', { name: 'Gift box texts' }))
  expect(cards()).toEqual(['Gift box textsDocument in the project WebshopOpen'])
  // No chip beside it for the same file.
  expect(document.querySelector('.attachment-chip')).toBeNull()
  await userEvent.click(card.getByRole('button', { name: 'Open' }))
  expect(nav.openFile).toHaveBeenCalledWith(TEXTS)
})

test('a scheduled job says when it runs and in which project, and opens that job', async () => {
  const { nav } = await mount(rowsOf([['cronjob_manage', { action: 'create' }, job()]]))
  await userEvent.click(within(await screen.findByRole('group', { name: 'Gift box stock' })).getByRole('button', { name: 'Open' }))
  expect(cards()).toEqual(['Gift box stockFridays at 8:00 AM, in the project WebshopOpen'])
  expect(nav.navigate).toHaveBeenCalledWith('cron')
  expect(takeCronJob()).toEqual({ profile: 'neo', id: 'j1' })
  expect(takeCronJob()).toBeNull()
})

test.each([
  ['in no project', { projects: [] }],
  ['with the projects off', { ...IN_SHOP, enabled: false }]
])('%s only the kind and the schedule are told', async (_what, init) => {
  await mount(rowsOf([[DOC, {}, doc()], ['cronjob_manage', {}, job()]]), init)
  expect(cards()).toEqual(['Gift box textsDocumentOpen', 'Gift box stockFridays at 8:00 AMOpen'])
})

test('what is gone, outside of the documents, or another bot\'s has no button', async () => {
  const outside = '/Users/u/.ssh/config.md'
  const { api } = await mount(rowsOf([[DOC, {}, doc(`${ROOT}/webshop/gone.md`)], [DOC, {}, doc(outside)], [DOC, {}, doc(`${ROOT}/../x/y.md`)], ['cronjob_manage', {}, job('j2', 'Old one')], ['cronjob_manage', {}, job()]]), IN_SHOP, { jobs: [{ ...JOB, profile: 'mira' }] })
  expect(cards()).toHaveLength(5)
  expect(screen.queryByRole('button', { name: 'Open' })).toBeNull()
  // Nothing is looked for outside.
  expect([...new Set(api.docsList.mock.calls.map(([d]) => d))]).toEqual([`${ROOT}/webshop`])
})

test('the chip of the file stays when the card cannot open it', async () => {
  await mount(rowsOf([[DOC, { path: TEXTS }, doc()]]), IN_SHOP, { files: [] })
  expect(cards()).toEqual(['texts.mdDocument in the project Webshop'])
  expect([...document.querySelectorAll('.attachment-chip')].map((c) => c.textContent)).toEqual(['texts.md'])
})

test('a document that an approval moved opens at its new place', async () => {
  const files = [entry(`${ROOT}/drafts/plan.md`, 'The plan'), entry(`${ROOT}/a.md`, 'A')]
  const rows = [...rowsOf([[DOC, {}, doc(`${ROOT}/drafts/plan.md`)], [DOC, {}, doc(`${ROOT}/a.md`)]]), ...rowsOf([[DOC, {}, doc(`${ROOT}/drafts/plan.md`)]], 100)]
  const waiting = proposal('pp_1', 'Shop', { docs: ['drafts', 'a.md'] })
  const { api, nav, push } = await mount(rows, { proposals: [waiting] }, { files })
  const open = () => screen.getAllByRole('button', { name: 'Open' })
  expect(open()).toHaveLength(3)
  files.splice(0, 2, entry(`${ROOT}/shop/drafts/plan.md`, 'The plan'), entry(`${ROOT}/a.md`, 'A'))
  const before = api.docsList.mock.calls.length
  await push({ proposals: [{ ...waiting, status: 'created', projectId: 'p_2', left: ['a.md'] }], projects: [project('p_2', 'Shop', { folder: 'shop' })] })
  expect(cards()).toEqual(['The planDocument in the project ShopOpen', 'ADocumentOpen', 'The planDocument in the project ShopOpen'])
  await userEvent.click(open()[0])
  expect(nav.openFile).toHaveBeenLastCalledWith(`${ROOT}/shop/drafts/plan.md`)
  await userEvent.click(open()[1])
  expect(nav.openFile).toHaveBeenLastCalledWith(`${ROOT}/a.md`)
  // The old folder and the new one, once for all cards.
  expect(api.docsList.mock.calls.slice(before).map(([d]) => d).sort()).toEqual([`${ROOT}/drafts`, `${ROOT}/shop/drafts`])
})

test('what a bot wrote is plain text', async () => {
  await mount(rowsOf([['cronjob_manage', {}, job('j9', '[x](https://a.example)‮ <img src=x>')]]))
  expect(cards()).toEqual(['[x](https://a.example)[U+202E] <img src=x>Fridays at 8:00 AM'])
  expect(document.querySelectorAll('.pj-result a, .pj-result img')).toHaveLength(0)
})

test('many cards share one request', async () => {
  const { api } = await mount([0, 100, 200].flatMap((at) => rowsOf([[DOC, {}, doc()], ['cronjob_manage', {}, job()]], at)))
  expect(cards()).toHaveLength(6)
  expect(api.docsList).toHaveBeenCalledTimes(1)
  expect(api.docsPlaces).toHaveBeenCalledTimes(1)
  expect(api.cronJobs).toHaveBeenCalledTimes(1)
})

test('in a lent bot\'s conversation nothing is asked for and nothing can be opened', async () => {
  const { api } = await mount(rowsOf([[DOC, {}, doc()], ['cronjob_manage', {}, job()]]), IN_SHOP, { profile: 'remote:0123456789abcdef' })
  expect(cards()).toEqual(['texts.mdDocument', 'Gift box stockFridays at 8:00 AM'])
  for (const f of [api.docsPlaces, api.docsList, api.cronJobs]) expect(f).not.toHaveBeenCalled()
})

test('only results of these tools that succeeded count', () => {
  const step = (name: string, result: unknown, x: object = {}) => ({ id: 'c', name, result, ...x })
  const none = { docs: [], jobs: [] }
  for (const s of [step('read_file', doc()), step(DOC, doc(), { isError: true }), step(DOC, undefined), step(DOC, '{"result":"Error: no"}'), step('cronjob_manage', '{"success":false,"error":"x"}'), step('cronjob_manage', '{"success":true,"job":{"job_id":"j1"}}')]) expect(resultsOf([s])).toEqual(none)
  expect(resultsOf([step('tool_call', job(), { args: { name: 'cronjob_manage' } })]).jobs).toEqual([{ id: 'j1', name: 'Gift box stock', schedule: '0 8 * * 5' }])
})
