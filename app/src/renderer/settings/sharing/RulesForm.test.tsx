import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { createI18n } from '../../../shared/i18n'
import { LocalizedError, encodeError } from '../../../shared/i18n/errors'
import type { NissoApi } from '../../../shared/ipc'
import { UNLIMITED, type ShareRules } from '../../../shared/sharing'
import type { SharingSource } from '../../../shared/sharing-host'
import { I18nProvider } from '../../i18n/I18nProvider'
import { RULES, source } from './fixtures'
import { defaultRules, RulesForm } from './RulesForm'

function mount(o: { value?: Partial<ShareRules>; source?: Partial<SharingSource>; taken?: string[]; api?: object } = {}) {
  const api = { sharingPickFolder: vi.fn(async (): Promise<string | null> => '/Users/g/anna'), sharingCheckFolder: vi.fn(async (): Promise<string | null> => null), ...o.api }
  window.nisso = api as unknown as NissoApi
  const onChange = vi.fn()
  const src = source(o.source)
  function Host() {
    const [value, setValue] = useState<ShareRules>({ ...defaultRules(src), ...o.value })
    return <RulesForm value={value} source={src} guest="Anna" taken={o.taken} onChange={(v) => (onChange(v), setValue(v))} />
  }
  const view = render(<Host />)
  return { api, onChange, view }
}
const sw = (name: string) => screen.getByRole('switch', { name })
const lastOf = (f: ReturnType<typeof vi.fn>): ShareRules => f.mock.lastCall![0] as ShareRules

test('the defaults: shared memory, no folder, everything off, 50 messages a day', () => {
  expect(defaultRules(source())).toEqual({ memory: 'shared', guestMcp: false, folder: null, terminal: false, webSearch: false, mcp: [], dailyLimit: 50 })
  expect(defaultRules(source({ memoryShareable: false })).memory).toBe('own')
  mount()
  expect(screen.getByRole('radio', { name: /^Shared/ })).toBeChecked()
  for (const s of screen.getAllByRole('switch')) expect(s).toHaveAttribute('aria-checked', 'false')
  expect(screen.getByRole('combobox', { name: 'Daily limit' })).toHaveValue('50')
})

test('what is not in this version is not shown: the browser', () => {
  mount()
  expect(screen.queryByText(/browser/i)).toBeNull()
})

test('the guest\'s own MCP servers: off by default, a row below the bot\'s own MCP group, with the cost said once on', async () => {
  const { onChange } = mount()
  const groups = screen.getAllByRole('region').map((g) => g.getAttribute('aria-label'))
  expect(groups.indexOf('MCPs')).toBeGreaterThan(-1)
  expect(groups.indexOf("The guest's MCPs")).toBeGreaterThan(groups.indexOf('MCPs'))
  expect(sw("The guest's own MCPs")).toHaveAttribute('aria-checked', 'false')
  expect(screen.queryByText(/every call/i)).toBeNull()
  await userEvent.click(sw("The guest's own MCPs"))
  expect(lastOf(onChange).guestMcp).toBe(true)
  expect(screen.getByRole('note')).toHaveTextContent(
    'The guest can lend the bot tools that run on their own computer, such as their mail. They approve every call; you are not asked. Whatever a tool returns passes through your computer. Once such a tool is available in a conversation, that conversation no longer writes to the shared memory, even if the bot never used it.'
  )
  expect(screen.getByText("Can use the guest's own MCPs")).toBeInTheDocument()
  await userEvent.click(sw("The guest's own MCPs"))
  expect(lastOf(onChange).guestMcp).toBe(false)
  expect(screen.getByText("Cannot use the guest's own MCPs")).toBeInTheDocument()
})

test('the guest\'s own MCP switch is there also for a bot without MCP servers, and leaves the bot\'s own warning alone', () => {
  mount({ source: { mcp: [] }, value: { guestMcp: true } })
  expect(sw("The guest's own MCPs")).toHaveAttribute('aria-checked', 'true')
  expect(screen.getAllByRole('note')).toHaveLength(1)
  expect(screen.queryByText(/not running in the shared folder/)).toBeNull()
})

test('each memory mode says what it gives away, and can be chosen', async () => {
  const { onChange } = mount()
  expect(screen.getByRole('radio', { name: /Shared.*Anna can find out anything in it.*also acts on your own bot/ })).toBeInTheDocument()
  expect(screen.getByRole('radio', { name: /Read only.*Anna can find out anything in it/ })).toBeInTheDocument()
  await userEvent.click(screen.getByRole('radio', { name: /Separate.*Anna/ }))
  expect(lastOf(onChange).memory).toBe('own')
})

test('a bot whose memory cannot be shared offers only its own', () => {
  mount({ source: { memoryShareable: false } })
  expect(screen.getAllByRole('radio')).toHaveLength(1)
  expect(screen.getByRole('radio', { name: /^Separate/ })).toBeChecked()
  expect(screen.getByText(/memory cannot be shared/)).toBeInTheDocument()
})

test('a share that still says shared, of a bot whose memory cannot be any more, falls to its own', async () => {
  const { onChange } = mount({ source: { memoryShareable: false }, value: { memory: 'shared' } })
  expect(screen.getByRole('radio', { name: /^Separate/ })).toBeChecked()
  expect(screen.getByText('Does not know the bot’s memory')).toBeInTheDocument()
  await waitFor(() => expect(lastOf(onChange).memory).toBe('own'))
})

test.each<[string, number]>([['being chosen', 0], ['being checked', 1]])('a folder still %s does not come back after it was switched off', async (_when, n) => {
  let go: (v: string | null) => void = () => {}
  const wait = () => new Promise<string | null>((r) => (go = r))
  const { onChange } = mount({
    value: { folder: { path: '/old', write: true } },
    api: n === 0 ? { sharingPickFolder: vi.fn(wait) } : { sharingCheckFolder: vi.fn(wait) }
  })
  await userEvent.click(screen.getByRole('button', { name: 'Change folder' }))
  await userEvent.click(sw('Access to a folder'))
  expect(lastOf(onChange).folder).toBeNull()
  await act(async () => go(n === 0 ? '/new' : null))
  expect(lastOf(onChange).folder).toBeNull()
  expect(sw('Access to a folder')).toHaveAttribute('aria-checked', 'false')
})

test('the folder is checked as soon as it is chosen', async () => {
  const { api, onChange } = mount()
  await userEvent.click(sw('Access to a folder'))
  await waitFor(() => expect(lastOf(onChange).folder).toEqual({ path: '/Users/g/anna', write: false }))
  expect(api.sharingCheckFolder).toHaveBeenCalledWith('/Users/g/anna', undefined)
  expect(screen.getByText('/Users/g/anna')).toBeInTheDocument()
  await userEvent.click(sw('May change files in it'))
  expect(lastOf(onChange).folder).toEqual({ path: '/Users/g/anna', write: true })
})

test('a refused folder says why and is not taken', async () => {
  const { onChange } = mount({ api: { sharingCheckFolder: vi.fn(async () => encodeError('sharing.folderProtected')) } })
  await userEvent.click(sw('Access to a folder'))
  expect(await screen.findByRole('alert')).toHaveTextContent(/You can't share this folder/)
  expect(onChange).not.toHaveBeenCalled()
  expect(sw('Access to a folder')).toHaveAttribute('aria-checked', 'false')
})

test('a check that fails refuses the folder too; a cancelled choice changes nothing', async () => {
  const a = mount({ api: { sharingCheckFolder: vi.fn(async () => Promise.reject(new LocalizedError('sharing.folderMissing'))) } })
  await userEvent.click(sw('Access to a folder'))
  expect(await screen.findByRole('alert')).toHaveTextContent(/can't be found/)
  expect(a.onChange).not.toHaveBeenCalled()
  a.view.unmount()
  const b = mount({ api: { sharingPickFolder: vi.fn(async () => null) } })
  await userEvent.click(sw('Access to a folder'))
  expect(b.api.sharingCheckFolder).not.toHaveBeenCalled()
  expect(b.onChange).not.toHaveBeenCalled()
  expect(screen.queryByRole('alert')).toBeNull()
})

test.each([['/Users/g/anna'], ['/Users/g'], ['/Users/g/anna/sub']])('a folder that another bot of the same invite gets is refused (%s)', async (taken) => {
  const { onChange } = mount({ taken: [taken] })
  await userEvent.click(sw('Access to a folder'))
  expect(await screen.findByRole('alert')).toHaveTextContent(/Another share already uses this folder/)
  expect(onChange).not.toHaveBeenCalled()
})

test('a folder whose name only begins the same is another one', async () => {
  const { onChange } = mount({ taken: ['/Users/g/ann'] })
  await userEvent.click(sw('Access to a folder'))
  await waitFor(() => expect(lastOf(onChange).folder?.path).toBe('/Users/g/anna'))
})

test('another folder keeps whether it may be written; a refused one keeps the old folder', async () => {
  const sharingCheckFolder = vi.fn(async (): Promise<string | null> => null)
  const { onChange } = mount({ value: { folder: { path: '/old', write: true } }, api: { sharingCheckFolder } })
  await userEvent.click(screen.getByRole('button', { name: 'Change folder' }))
  await waitFor(() => expect(lastOf(onChange).folder).toEqual({ path: '/Users/g/anna', write: true }))
  sharingCheckFolder.mockResolvedValue(encodeError('sharing.folderTaken'))
  await userEvent.click(screen.getByRole('button', { name: 'Change folder' }))
  await screen.findByRole('alert')
  expect(lastOf(onChange).folder).toEqual({ path: '/Users/g/anna', write: true })
})

test('what was switched while the folder was being chosen is kept', async () => {
  let pick: (p: string) => void = () => {}
  const { onChange } = mount({ api: { sharingPickFolder: vi.fn(() => new Promise<string>((r) => (pick = r))) } })
  await userEvent.click(sw('Access to a folder'))
  await userEvent.click(sw('Web search and reading pages'))
  pick('/x')
  await waitFor(() => expect(lastOf(onChange)).toMatchObject({ webSearch: true, folder: { path: '/x' } }))
})

test('the terminal needs a folder, and goes with it', async () => {
  const { onChange } = mount()
  expect(sw('Terminal')).toBeDisabled()
  expect(screen.getByText('Choose a folder first.')).toBeInTheDocument()
  await userEvent.click(sw('Access to a folder'))
  await waitFor(() => expect(sw('Terminal')).toBeEnabled())
  expect(screen.getByText(/no internet/i)).toBeInTheDocument()
  expect(screen.getByText(/no processor or disk limit/i)).toBeInTheDocument()
  await userEvent.click(sw('Terminal'))
  expect(lastOf(onChange).terminal).toBe(true)
  await userEvent.click(sw('Access to a folder'))
  expect(lastOf(onChange)).toMatchObject({ folder: null, terminal: false })
})

test('each MCP server says whose rights it has, and is listed once on', async () => {
  const { onChange } = mount()
  expect(screen.getAllByText('Runs with your rights, and may write outside the shared folder.')).toHaveLength(2)
  expect(screen.queryByRole('note', { name: /MCP/ })).toBeNull()
  await userEvent.click(sw('crm'))
  expect(lastOf(onChange).mcp).toEqual(['crm'])
  await userEvent.click(sw('mail'))
  await userEvent.click(sw('crm'))
  expect(lastOf(onChange).mcp).toEqual(['mail'])
})

test('an MCP server that is on is warned of', () => {
  mount({ value: { mcp: ['crm'] } })
  expect(screen.getByRole('note')).toBeInTheDocument()
})

test('the folder says what may not be put there, and whose its files are', async () => {
  mount({ value: { folder: { path: '/f', write: true } } })
  expect(screen.getByText(/use git/)).toBeInTheDocument()
  expect(screen.getByText(/stranger's file/)).toBeInTheDocument()
})

test('a bot without MCP servers has no such block; one that is gone can be switched off', async () => {
  const a = mount({ source: { mcp: [] } })
  expect(screen.queryByText('MCPs')).toBeNull()
  a.view.unmount()
  const { onChange } = mount({ source: { mcp: [] }, value: { mcp: ['old'] } })
  expect(screen.getByText(/no longer has this one/)).toBeInTheDocument()
  await userEvent.click(sw('old'))
  expect(lastOf(onChange).mcp).toEqual([])
})

test('the daily limit, also one that is not on the list', async () => {
  const { onChange } = mount({ value: { dailyLimit: 33 } })
  const sel = screen.getByRole('combobox', { name: 'Daily limit' })
  expect(sel).toHaveValue('33')
  await userEvent.selectOptions(sel, '100')
  expect(lastOf(onChange).dailyLimit).toBe(100)
})

test('the daily limit goes up to unlimited, which says what it costs', async () => {
  const { onChange, view } = mount()
  const sel = screen.getByRole('combobox', { name: 'Daily limit' })
  expect(within(sel).getAllByRole('option').map((o) => o.textContent)).toEqual([
    '10 messages', '20 messages', '50 messages', '100 messages', '200 messages', '500 messages', '1000 messages', '2000 messages', 'Unlimited'
  ])
  expect(screen.queryByText(/can use it up/)).toBeNull()
  await userEvent.selectOptions(sel, 'Unlimited')
  expect(lastOf(onChange).dailyLimit).toBe(UNLIMITED)
  view.unmount()
  mount({ value: { dailyLimit: UNLIMITED } })
  expect(screen.getByRole('combobox', { name: 'Daily limit' })).toHaveDisplayValue('Unlimited')
  expect(screen.getByText(/can use it up/)).toBeInTheDocument()
})

test('the summary follows the rules', async () => {
  mount()
  const can = () => within(screen.getByRole('list', { name: 'What Anna can ask for' }))
  const cannot = () => within(screen.getByRole('list', { name: 'What they cannot' }))
  expect(cannot().getByText('Does not search the internet or read pages')).toBeInTheDocument()
  expect(cannot().getByText('Sees none of your folders')).toBeInTheDocument()
  await userEvent.click(sw('Web search and reading pages'))
  expect(can().getByText('Searches the internet and reads pages')).toBeInTheDocument()
  await userEvent.click(sw('Access to a folder'))
  expect(await can().findByText('Reads in this folder: anna')).toBeInTheDocument()
  await userEvent.click(sw('May change files in it'))
  expect(can().getByText('Reads and writes in this folder: anna')).toBeInTheDocument()
})

test('in English', () => {
  window.nisso = {} as NissoApi
  render(
    <I18nProvider lang="en">
      <RulesForm value={RULES} source={source()} guest="Anna" onChange={() => {}} />
    </I18nProvider>
  )
  expect(screen.getByRole('switch', { name: 'Access to a folder' })).toBeInTheDocument()
  expect(screen.getByRole('list', { name: 'What Anna can ask for' })).toBeInTheDocument()
  createI18n('en')
})
