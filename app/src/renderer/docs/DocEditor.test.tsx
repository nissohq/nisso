import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { DocChange, DocWriteResult } from '../../shared/docs'
import type { NissoApi } from '../../shared/ipc'
import { NavProvider, type Nav } from '../shell/Nav'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'
import { possessive } from './ConflictView'
import { DocEditor, splitTitle } from './DocEditor'
import './docs.css'

const P = '/h/Documents/Nisso/acme/q1.md'
const TEXT = '---\nicon: 🎯\ncover: blue\n---\n# Q1 plan\n\n## Goals\n\n- 200 lead\n- Newsletter\n\n<details>raw</details>\n'

function setup(over: Partial<NissoApi> = {}) {
  let changed: ((c: DocChange) => void) | null = null
  const docWrite = vi.fn(async (): Promise<DocWriteResult> => ({ ok: true, hash: 'h2', mtime: 2 }))
  window.nisso = {
    docOpen: vi.fn(async () => ({ path: P, text: TEXT, hash: 'h1', mtime: 1, editing: 'nim' })),
    docWrite,
    docVersions: vi.fn(async () => [{ id: 'v2', at: Date.now(), author: 'nim', kind: 'edit', summary: 'Goals' }, { id: 'v1', at: Date.now() - 60_000, author: 'Te', kind: 'create', summary: 'Created' }]),
    docVersion: vi.fn(async () => TEXT),
    docRestore: vi.fn(async () => ({ ok: true, hash: 'h3', mtime: 3 })),
    docStash: vi.fn(async () => null),
    docWatch: vi.fn(async () => {}),
    docUnwatch: vi.fn(async () => {}),
    docImage: vi.fn(async () => null),
    docLinks: vi.fn(async () => ({ incoming: [{ path: '/h/x.md', title: 'Weekly meeting', sub: 'meeting', exists: true, kind: 'doc' }], outgoing: [] })),
    docShare: vi.fn(async () => {}),
    onDocChanged: (cb: (c: DocChange) => void) => {
      changed = cb
      return () => {}
    },
    onDocPresence: () => () => {},
    bots: vi.fn(async () => [{ name: 'nim', displayName: 'Nim', state: 'idle' }, { name: 'mira', displayName: 'Mira', state: 'idle' }]),
    botProfiles: vi.fn(async () => []),
    revealInFinder: vi.fn(async () => {}),
    copyText: vi.fn(async () => {}),
    ...over
  } as unknown as NissoApi
  const openSession = vi.fn()
  const host = { open: vi.fn(), close: vi.fn(), openItem: vi.fn(), openTask: vi.fn(), selectedKey: null } as PaneHost
  const nav = { route: 'files', navigate() {}, openSession, openBot() {}, openFile() {}, consumeReveal() {} } as Nav
  render(
    <PaneHostProvider value={host}>
      <NavProvider value={nav}>
        <DocEditor path={P} place={{ label: 'Nisso documents', path: '/h/Documents/Nisso' }} favorite={false} onFavorite={() => {}} onCrumb={() => {}} onClose={() => {}} onOpenDoc={() => {}} />
      </NavProvider>
    </PaneHostProvider>
  )
  return { docWrite, openSession, emit: (c: DocChange) => act(() => changed?.(c)) }
}

beforeEach(() => window.localStorage.clear())

test('splitTitle keeps the heading line and the gap verbatim', () => {
  expect(splitTitle('# Title  \n\n\ntext\n')).toEqual({ line: '# Title  \n', title: 'Title', gap: '\n\n', rest: 'text\n' })
  expect(splitTitle('text')).toEqual({ line: null, title: '', gap: '', rest: 'text' })
})

test('possessive names', () => {
  expect(possessive('Mira')).toBe('Miráé')
  expect(possessive('Nim')).toBe('Nimé')
  expect(possessive('Ben')).toBe('Bené')
})

test('loads title, icon, bot presence and history; a title edit saves against the loaded hash, the rest untouched', async () => {
  const { docWrite } = setup()
  const title = await screen.findByRole('textbox', { name: 'Title' })
  await waitFor(() => expect(title).toHaveValue('Q1 plan'))
  expect(screen.getByRole('button', { name: 'Change icon' })).toHaveTextContent('🎯')
  expect(screen.getByText(/is editing…/)).toBeInTheDocument()
  expect(await screen.findByText('History')).toBeInTheDocument()
  expect(screen.getByText(/· Saved/)).toBeInTheDocument()
  fireEvent.change(title, { target: { value: 'Q1 marketing plan' } })
  await waitFor(() => expect(docWrite).toHaveBeenCalled(), { timeout: 2000 })
  expect(docWrite).toHaveBeenCalledWith(P, TEXT.replace('# Q1 plan', '# Q1 marketing plan'), 'h1')
})

test('a conflict keeps the unsaved text, offers the three ways out, and merges per block', async () => {
  const theirs = TEXT.replace('- 200 lead', '- 300 lead')
  const docWrite = vi
    .fn<(...a: unknown[]) => Promise<DocWriteResult>>()
    .mockResolvedValueOnce({ ok: false, conflict: { text: theirs, hash: 'hm', author: 'mira', at: Date.now() } })
    .mockResolvedValue({ ok: true, hash: 'h9', mtime: 9 })
  setup({ docWrite: docWrite as unknown as NissoApi['docWrite'], bots: vi.fn(async () => [{ name: 'mira', displayName: 'Mira', state: 'idle' as const }]) })
  const title = await screen.findByRole('textbox', { name: 'Title' })
  await waitFor(() => expect(title).toHaveValue('Q1 plan'))
  fireEvent.change(title, { target: { value: 'Q1 new' } })
  expect(await screen.findByText(/Mira saved this document in the meantime/, {}, { timeout: 2000 })).toBeInTheDocument()
  expect(screen.getByText(/Unsaved · autosave is paused/)).toBeInTheDocument()
  expect(title).toHaveValue('Q1 new')
  expect(screen.getByRole('button', { name: 'Load Mira’s version' })).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Compare versions' }))
  const cmp = screen.getByLabelText('Compare versions')
  // mine: the title; theirs: the list item. Take theirs for the list item.
  await userEvent.click(within(cmp).getByRole('button', { name: /300 lead/ }))
  expect(within(cmp).getByText(/1 from you, 1 from Mira/)).toBeInTheDocument()
  await userEvent.click(within(cmp).getByRole('button', { name: 'Save merged version' }))
  await waitFor(() => expect(docWrite).toHaveBeenCalledTimes(2))
  expect(docWrite.mock.calls[1]).toEqual([P, TEXT.replace('# Q1 plan', '# Q1 new').replace('- 200 lead', '- 300 lead'), 'hm'])
})

test('a bot change while nothing is unsaved reloads and marks the changed blocks', async () => {
  const { emit } = setup()
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('Q1 plan'))
  await waitFor(() => expect(document.querySelector('.doc-prose li')).not.toBeNull())
  emit({ path: P, text: TEXT.replace('- Newsletter', '- Newsletter 1500'), hash: 'hn', at: Date.now(), author: 'nim' })
  await waitFor(() => expect(document.querySelector('.doc-prose')?.textContent).toContain('Newsletter 1500'))
  await waitFor(() => expect(document.querySelector('.doc-changed')).not.toBeNull())
  expect(document.querySelector('.doc-changed-by')?.textContent).toContain('edited it · now')
  expect(screen.queryByRole('alert')).toBeNull()
})

test('Sharing with a bot marks presence and opens the bot chat with the message', async () => {
  const { openSession } = setup()
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('Q1 plan'))
  await userEvent.click(screen.getByRole('button', { name: '@ Share with a bot' }))
  const pop = screen.getByRole('dialog', { name: 'Share with a bot' })
  await userEvent.click(await within(pop).findByRole('button', { name: /Mira/ }))
  await userEvent.type(within(pop).getByRole('textbox'), 'Update the table.')
  await userEvent.click(within(pop).getByRole('button', { name: 'Hand over to Mira' }))
  await waitFor(() => expect(window.nisso.docShare).toHaveBeenCalledWith(P, 'mira'))
  expect(openSession).toHaveBeenCalledWith('', 'mira', `Update the table.\n\nDocument: ${P}`)
})

test('Related lists the documents linking here', async () => {
  setup()
  await userEvent.click(await screen.findByRole('tab', { name: 'Related' }))
  expect(await screen.findByText('Linked from · 1')).toBeInTheDocument()
  expect(screen.getByText('Weekly meeting')).toBeInTheDocument()
})

// ---- final review fixes ----

const loaded = async () => {
  const title = await screen.findByRole('textbox', { name: 'Title' })
  await waitFor(() => expect(title).toHaveValue('Q1 plan'))
  await waitFor(() => expect(screen.getByText(/· Saved/)).toBeInTheDocument())
  return title
}

test('C1: a conflict sets the unsaved text aside in the history, again while typing, and when leaving', async () => {
  const theirs = TEXT.replace('- 200 lead', '- 300 lead')
  const docWrite = vi.fn<(...a: unknown[]) => Promise<DocWriteResult>>().mockResolvedValue({ ok: false, conflict: { text: theirs, hash: 'hm', author: 'mira', at: Date.now() } })
  const docStash = vi.fn(async () => null)
  setup({ docWrite: docWrite as unknown as NissoApi['docWrite'], docStash: docStash as unknown as NissoApi['docStash'] })
  const title = await loaded()
  fireEvent.change(title, { target: { value: 'Q1 new' } })
  await screen.findByText(/set it aside in History/, {}, { timeout: 2000 })
  await waitFor(() => expect(docStash).toHaveBeenCalledWith(P, TEXT.replace('# Q1 plan', '# Q1 new')))
  // Typing on: autosave stays paused, the newest text is set aside again.
  fireEvent.change(title, { target: { value: 'Q1 newer' } })
  await waitFor(() => expect(docStash).toHaveBeenLastCalledWith(P, TEXT.replace('# Q1 plan', '# Q1 newer')), { timeout: 2000 })
  expect(docWrite).toHaveBeenCalledTimes(1)
  // Leaving the editor while the conflict is open stashes once more (never writes over the bot's file).
  fireEvent.change(title, { target: { value: 'Q1 newest' } })
  cleanup()
  expect(docStash).toHaveBeenLastCalledWith(P, TEXT.replace('# Q1 plan', '# Q1 newest'))
  expect(docWrite).toHaveBeenCalledTimes(1)
})

test('C1: the comparison footer says exactly what can be restored', async () => {
  const docWrite = vi.fn<(...a: unknown[]) => Promise<DocWriteResult>>().mockResolvedValue({ ok: false, conflict: { text: TEXT.replace('- 200', '- 300'), hash: 'hm', author: 'mira', at: Date.now() } })
  setup({ docWrite: docWrite as unknown as NissoApi['docWrite'], bots: vi.fn(async () => [{ name: 'mira', displayName: 'Mira', state: 'idle' as const }]) })
  fireEvent.change(await loaded(), { target: { value: 'Q1 new' } })
  await userEvent.click(await screen.findByRole('button', { name: 'Compare versions' }, { timeout: 2000 }))
  expect(within(screen.getByLabelText('Compare versions')).getByText(/your unsaved text \(“You \(unsaved\)”\) and .*Mira.* are both there/)).toBeInTheDocument()
})

test('I1: autosaves never overlap; the next one is based on our own last save', async () => {
  let release: (r: DocWriteResult) => void = () => undefined
  const docWrite = vi
    .fn<(...a: unknown[]) => Promise<DocWriteResult>>()
    .mockImplementationOnce(() => new Promise((res) => (release = res)))
    .mockResolvedValue({ ok: true, hash: 'h3', mtime: 3 })
  setup({ docWrite: docWrite as unknown as NissoApi['docWrite'] })
  const title = await loaded()
  fireEvent.change(title, { target: { value: 'Q1 a' } })
  await waitFor(() => expect(docWrite).toHaveBeenCalledTimes(1), { timeout: 2000 })
  fireEvent.change(title, { target: { value: 'Q1 ab' } })
  await new Promise((r) => setTimeout(r, 1000))
  expect(docWrite).toHaveBeenCalledTimes(1)
  await act(async () => release({ ok: true, hash: 'h2', mtime: 2 }))
  await waitFor(() => expect(docWrite).toHaveBeenCalledTimes(2))
  expect(docWrite.mock.calls[0]).toEqual([P, TEXT.replace('# Q1 plan', '# Q1 a'), 'h1'])
  expect(docWrite.mock.calls[1]).toEqual([P, TEXT.replace('# Q1 plan', '# Q1 ab'), 'h2'])
  expect(screen.queryByText(/in the meantime/)).toBeNull()
})

test('I8: "Keep mine" when the disk changed again re-enters the conflict with the newest text', async () => {
  const t1 = TEXT.replace('- 200', '- 300')
  const t2 = TEXT.replace('- 200', '- 400')
  const docWrite = vi
    .fn<(...a: unknown[]) => Promise<DocWriteResult>>()
    .mockResolvedValueOnce({ ok: false, conflict: { text: t1, hash: 'hm', author: 'mira', at: Date.now() } })
    .mockResolvedValueOnce({ ok: false, conflict: { text: t2, hash: 'hn', author: 'nim', at: Date.now() } })
    .mockResolvedValue({ ok: true, hash: 'h9', mtime: 9 })
  setup({ docWrite: docWrite as unknown as NissoApi['docWrite'] })
  fireEvent.change(await loaded(), { target: { value: 'Q1 new' } })
  await screen.findByText(/Mira saved this document in the meantime/, {}, { timeout: 2000 })
  await userEvent.click(screen.getByRole('button', { name: 'Keep mine' }))
  expect(await screen.findByText(/Nim saved this document in the meantime/)).toBeInTheDocument()
  expect(docWrite.mock.calls[1][2]).toBe('hm')
  await userEvent.click(screen.getByRole('button', { name: 'Keep mine' }))
  await waitFor(() => expect(screen.queryByText(/saved this document in the meantime/)).toBeNull())
  expect(docWrite.mock.calls[2]).toEqual([P, TEXT.replace('# Q1 plan', '# Q1 new'), 'hn'])
})

test('I9: a failed open leaves the editor read-only and never saves', async () => {
  const docWrite = vi.fn()
  setup({ docOpen: vi.fn(async () => Promise.reject(new Error('Not found.'))), docWrite: docWrite as unknown as NissoApi['docWrite'] })
  expect(await screen.findByText('Not found.')).toBeInTheDocument()
  const title = screen.getByRole('textbox', { name: 'Title' })
  expect(title).toHaveAttribute('readonly')
  fireEvent.change(title, { target: { value: 'x' } })
  await new Promise((r) => setTimeout(r, 1000))
  expect(docWrite).not.toHaveBeenCalled()
  expect(document.querySelector('.doc-prose')?.getAttribute('contenteditable')).toBe('false')
})

test('C3: a non-UTF-8 document opens read-only with the banner and is never written', async () => {
  const docWrite = vi.fn()
  setup({
    docOpen: vi.fn(async () => ({ path: P, text: '# �rv�z\n', hash: 'hx', mtime: 1, readOnly: true, notice: 'This file is not UTF-8 encoded, so it is read-only.' })),
    docWrite: docWrite as unknown as NissoApi['docWrite']
  })
  expect(await screen.findByText('This file is not UTF-8 encoded, so it is read-only.')).toBeInTheDocument()
  expect(screen.getByText(/· Read-only/)).toBeInTheDocument()
  const title = screen.getByRole('textbox', { name: 'Title' })
  expect(title).toHaveAttribute('readonly')
  fireEvent.change(title, { target: { value: 'x' } })
  await new Promise((r) => setTimeout(r, 1000))
  expect(docWrite).not.toHaveBeenCalled()
})

test('C2: a BOM document keeps its BOM and every character when the title is edited', async () => {
  const bomText = '﻿# Title\n\nText\n'
  const { docWrite } = setup({ docOpen: vi.fn(async () => ({ path: P, text: bomText, hash: 'h1', mtime: 1 })) })
  const title = await screen.findByRole('textbox', { name: 'Title' })
  await waitFor(() => expect(title).toHaveValue('Title'))
  fireEvent.change(title, { target: { value: 'Title 2' } })
  await waitFor(() => expect(docWrite).toHaveBeenCalled(), { timeout: 2000 })
  expect(docWrite).toHaveBeenCalledWith(P, '﻿# Title 2\n\nText\n', 'h1')
})
