import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import type { DocChange, DocWriteResult } from '../../shared/docs'
import type { NissoApi } from '../../shared/ipc'
import { NavProvider, type Nav } from '../shell/Nav'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'
import { DocEditor } from './DocEditor'
import { useDocFile, type DocFileOptions, type Draft, type DraftStore } from './useDocFile'

const P = '/h/Documents/Nisso/acme/q1.md'
const TEXT = '# Q1 plan\n\nGoals\n'

type Write = (path: string, text: string, base: string | null) => Promise<DocWriteResult>

function api(over: Partial<NissoApi> = {}) {
  let changed: ((c: DocChange) => void) | null = null
  const docWrite = vi.fn<Write>(async () => ({ ok: true, hash: 'h2', mtime: 2 }))
  const docStash = vi.fn(async () => null)
  window.nisso = {
    docOpen: vi.fn(async () => ({ path: P, text: TEXT, hash: 'h1', mtime: 1 })),
    docWrite,
    docStash,
    docVersions: vi.fn(async () => []),
    docRestore: vi.fn(async () => ({ ok: true, hash: 'h3', mtime: 3 })),
    docWatch: vi.fn(async () => {}),
    docUnwatch: vi.fn(async () => {}),
    docImage: vi.fn(async () => null),
    docLinks: vi.fn(async () => ({ incoming: [], outgoing: [] })),
    onDocChanged: (cb: (c: DocChange) => void) => {
      changed = cb
      return () => {}
    },
    onDocPresence: () => () => {},
    bots: vi.fn(async () => []),
    botProfiles: vi.fn(async () => []),
    ...over
  } as unknown as NissoApi
  return {
    docWrite: (over.docWrite as unknown as ReturnType<typeof vi.fn<Write>>) ?? docWrite,
    docStash: (over.docStash as unknown as typeof docStash) ?? docStash,
    emit: (c: DocChange) => act(() => changed?.(c))
  }
}

/** A stand-in editor: holds the text it was given, and what is "typed" into it. */
function mountEditor(extra: Partial<Pick<DocFileOptions, 'drafts' | 'onLink' | 'autosaveMs'>> = {}) {
  const ed = { text: '', loads: [] as string[] }
  const hook = renderHook(() =>
    useDocFile(P, {
      compose: () => ed.text,
      onLoad: (text, why) => {
        ed.text = text
        ed.loads.push(why)
      },
      ...extra
    })
  )
  const type = (text: string) =>
    act(() => {
      ed.text = text
      hook.result.current.changed()
    })
  const flush = () => act(() => hook.result.current.flush())
  return { ed, hook, type, flush }
}

const opened = async (hook: { result: { current: ReturnType<typeof useDocFile> } }) => waitFor(() => expect(hook.result.current.state).toBe('saved'))

function memoryDrafts(): DraftStore & { all: Map<string, Draft> } {
  const all = new Map<string, Draft>()
  return { all, get: (p) => all.get(p) ?? null, put: (p, d) => void all.set(p, d), drop: (p) => void all.delete(p), clear: () => all.clear() }
}

test('an unchanged document is never written', async () => {
  const { docWrite } = api()
  const { hook, flush } = mountEditor()
  await opened(hook)
  await flush()
  hook.unmount()
  await new Promise((r) => setTimeout(r, 10))
  expect(docWrite).not.toHaveBeenCalled()
})

test('BOM, CRLF and front matter come back byte for byte', async () => {
  const raw = '\uFEFF---\r\nicon: 🎯\r\ntitle: Plan\r\n---\r\n# Q1 plan\r\n\r\n## Goals\r\n\r\n- 200 lead\r\n- Newsletter\r\n'
  const { docWrite } = api({ docOpen: vi.fn(async () => ({ path: P, text: raw, hash: 'h1', mtime: 1 })) as unknown as NissoApi['docOpen'] })
  const host = { open: vi.fn(), close: vi.fn(), openItem: vi.fn(), openTask: vi.fn(), selectedKey: null } as PaneHost
  const nav = { route: 'files', navigate() {}, openSession() {}, openBot() {}, openFile() {}, consumeReveal() {} } as unknown as Nav
  const view = (
    <PaneHostProvider value={host}>
      <NavProvider value={nav}>
        <DocEditor path={P} place={{ label: 'Nisso documents', path: '/h/Documents/Nisso' }} favorite={false} onFavorite={() => {}} onCrumb={() => {}} onClose={() => {}} onOpenDoc={() => {}} />
      </NavProvider>
    </PaneHostProvider>
  )
  render(view)
  const title = await screen.findByRole('textbox', { name: 'Title' })
  await waitFor(() => expect(title).toHaveValue('Q1 plan'))
  await waitFor(() => expect(document.querySelector('.doc-prose li')).not.toBeNull())
  // Opened and left without a change: nothing is written.
  cleanup()
  await new Promise((r) => setTimeout(r, 10))
  expect(docWrite).not.toHaveBeenCalled()
  // A title edit changes the title and not one other byte.
  render(view)
  const again = await screen.findByRole('textbox', { name: 'Title' })
  await waitFor(() => expect(again).toHaveValue('Q1 plan'))
  fireEvent.change(again, { target: { value: 'Q1 goals' } })
  await waitFor(() => expect(docWrite).toHaveBeenCalled(), { timeout: 2000 })
  expect(docWrite).toHaveBeenCalledWith(P, raw.replace('# Q1 plan', '# Q1 goals'), 'h1')
})

test('changes during a save are saved after it', async () => {
  let release: (r: DocWriteResult) => void = () => undefined
  const docWrite = vi
    .fn<Write>()
    .mockImplementationOnce(() => new Promise((res) => (release = res)))
    .mockResolvedValue({ ok: true, hash: 'h3', mtime: 3 })
  api({ docWrite: docWrite as unknown as NissoApi['docWrite'] })
  const { hook, type } = mountEditor()
  await opened(hook)
  await type('A')
  let first!: Promise<void>
  act(() => void (first = hook.result.current.flush()))
  expect(hook.result.current.state).toBe('saving')
  await type('AB')
  act(() => void hook.result.current.flush())
  expect(docWrite).toHaveBeenCalledTimes(1)
  await act(async () => {
    release({ ok: true, hash: 'h2', mtime: 2 })
    await first
  })
  await waitFor(() => expect(docWrite).toHaveBeenCalledTimes(2))
  expect(docWrite.mock.calls[0]).toEqual([P, 'A', 'h1'])
  expect(docWrite.mock.calls[1]).toEqual([P, 'AB', 'h2'])
  await waitFor(() => expect(hook.result.current.state).toBe('saved'))
})

test('a lost answer is no conflict', async () => {
  const docWrite = vi
    .fn<Write>()
    // The write arrives on the Mac, but its answer is lost.
    .mockRejectedValueOnce(new Error('The connection was lost.'))
    // The retry is refused against the old hash: the disk has exactly what was sent.
    .mockResolvedValueOnce({ ok: false, conflict: { text: 'A', hash: 'h2', author: 'Te', at: 2 } })
    .mockResolvedValue({ ok: true, hash: 'h3', mtime: 3 })
  const { docStash } = api({ docWrite: docWrite as unknown as NissoApi['docWrite'] })
  const { hook, type, flush } = mountEditor()
  await opened(hook)
  await type('A')
  await flush()
  // Without drafts (the desktop) a lost connection is an error, as before.
  expect(hook.result.current.state).toBe('error')
  await flush()
  expect(docWrite.mock.calls[1]).toEqual([P, 'A', 'h1'])
  expect(hook.result.current.state).toBe('saved')
  expect(hook.result.current.conflict).toBeNull()
  expect(docStash).not.toHaveBeenCalled()
  // The next save is based on the hash the lost one made.
  await type('AB')
  await flush()
  expect(docWrite.mock.calls[2]).toEqual([P, 'AB', 'h2'])
  expect(hook.result.current.state).toBe('saved')
})

test('a lost answer is no conflict: the push of what was sent is ours', async () => {
  const docWrite = vi.fn<Write>().mockRejectedValueOnce(new Error('The connection was lost.'))
  const { docStash, emit } = api({ docWrite: docWrite as unknown as NissoApi['docWrite'] })
  const { hook, type, flush } = mountEditor()
  await opened(hook)
  await type('A')
  await flush()
  emit({ path: P, text: 'A', hash: 'h2', at: 2, author: 'Te' })
  expect(hook.result.current.conflict).toBeNull()
  expect(hook.result.current.state).toBe('saved')
  expect(docStash).not.toHaveBeenCalled()
})

test('a conflict stashes mine before anything else', async () => {
  const docWrite = vi.fn<Write>().mockResolvedValueOnce({ ok: false, conflict: { text: 'theirs', hash: 'hm', author: 'mira', at: 5 } })
  const { docStash } = api({ docWrite: docWrite as unknown as NissoApi['docWrite'] })
  const { ed, hook, type, flush } = mountEditor()
  await opened(hook)
  await type('mine')
  await flush()
  expect(hook.result.current.state).toBe('conflict')
  expect(hook.result.current.conflict).toMatchObject({ mine: 'mine', text: 'theirs', hash: 'hm', author: 'mira' })
  // Set aside at once, before any choice; nothing loaded over it, nothing written again.
  expect(docStash).toHaveBeenCalledWith(P, 'mine')
  expect(docWrite).toHaveBeenCalledTimes(1)
  expect(ed.text).toBe('mine')
  // Autosave is paused while it is open.
  await type('mine 2')
  await flush()
  expect(docWrite).toHaveBeenCalledTimes(1)
})

test("settle('mine') writes over the other's hash, settle('theirs') loads it", async () => {
  const conflict = { ok: false as const, conflict: { text: 'theirs', hash: 'hm', author: 'mira', at: 5 } }
  const docWrite = vi.fn<Write>().mockResolvedValueOnce(conflict).mockResolvedValueOnce({ ok: true, hash: 'h9', mtime: 9 }).mockResolvedValueOnce(conflict)
  api({ docWrite: docWrite as unknown as NissoApi['docWrite'] })
  const { ed, hook, type, flush } = mountEditor()
  await opened(hook)
  await type('mine')
  await flush()
  await act(() => hook.result.current.settle('mine'))
  expect(docWrite.mock.calls[1]).toEqual([P, 'mine', 'hm'])
  expect(hook.result.current.conflict).toBeNull()
  expect(hook.result.current.state).toBe('saved')
  await type('mine again')
  await flush()
  expect(docWrite.mock.calls[2]).toEqual([P, 'mine again', 'h9'])
  expect(hook.result.current.state).toBe('conflict')
  await act(() => hook.result.current.settle('theirs'))
  expect(ed.text).toBe('theirs')
  expect(ed.loads.at(-1)).toBe('remote')
  expect(hook.result.current.state).toBe('saved')
  expect(docWrite).toHaveBeenCalledTimes(3)
  // Theirs is now the base.
  await type('next')
  await flush()
  expect(docWrite.mock.calls[3]).toEqual([P, 'next', 'hm'])
})

test('an offline save keeps a draft and is sent on link up', async () => {
  const docWrite = vi.fn<Write>().mockRejectedValueOnce(new Error('No connection.')).mockResolvedValue({ ok: true, hash: 'h2', mtime: 2 })
  api({ docWrite: docWrite as unknown as NissoApi['docWrite'] })
  const drafts = memoryDrafts()
  let link: (s: 'up' | 'down') => void = () => undefined
  const { hook, type, flush } = mountEditor({
    drafts,
    onLink: (cb) => {
      link = cb
      return () => {}
    }
  })
  await opened(hook)
  await type('typed on the train')
  await flush()
  expect(drafts.get(P)).toMatchObject({ text: 'typed on the train', baseHash: 'h1' })
  // The link goes down (its news may come after the failed write).
  act(() => link('down'))
  expect(hook.result.current.state).toBe('offline')
  expect(hook.result.current.error).toBeNull()
  // While the link is down, more typing goes to the draft, not over the wire.
  await type('typed on the train, more')
  await flush()
  expect(docWrite).toHaveBeenCalledTimes(1)
  expect(drafts.get(P)?.text).toBe('typed on the train, more')
  expect(hook.result.current.state).toBe('offline')
  await act(async () => link('up'))
  await waitFor(() => expect(docWrite).toHaveBeenCalledTimes(2))
  expect(docWrite.mock.calls[1]).toEqual([P, 'typed on the train, more', 'h1'])
  await waitFor(() => expect(hook.result.current.state).toBe('saved'))
  expect(drafts.get(P)).toBeNull()
})

test('a lost answer is no conflict, even with more typed since', async () => {
  const docWrite = vi
    .fn<Write>()
    .mockRejectedValueOnce(new Error('The connection was lost.'))
    // The retry of the longer text is refused: the disk has the earlier text that was sent.
    .mockResolvedValueOnce({ ok: false, conflict: { text: 'A', hash: 'h2', author: 'Te', at: 2 } })
    .mockResolvedValue({ ok: true, hash: 'h3', mtime: 3 })
  const { docStash } = api({ docWrite: docWrite as unknown as NissoApi['docWrite'] })
  const { hook, type, flush } = mountEditor()
  await opened(hook)
  await type('A')
  await flush()
  await type('AB')
  await flush()
  expect(docWrite.mock.calls[1]).toEqual([P, 'AB', 'h1'])
  await waitFor(() => expect(docWrite).toHaveBeenCalledTimes(3))
  expect(docWrite.mock.calls[2]).toEqual([P, 'AB', 'h2'])
  await waitFor(() => expect(hook.result.current.state).toBe('saved'))
  expect(hook.result.current.conflict).toBeNull()
  expect(docStash).not.toHaveBeenCalled()
})

test('a non-link error on the phone shows the error, and the next edit is written to the Mac', async () => {
  const docWrite = vi.fn<Write>().mockRejectedValueOnce(new Error('The document is too large.')).mockResolvedValue({ ok: true, hash: 'h2', mtime: 2 })
  api({ docWrite: docWrite as unknown as NissoApi['docWrite'] })
  const drafts = memoryDrafts()
  const { hook, type, flush } = mountEditor({ drafts, onLink: () => () => {} })
  await opened(hook)
  await type('big')
  await flush()
  expect(hook.result.current.state).toBe('error')
  expect(hook.result.current.error).toBe('The document is too large.')
  expect(drafts.get(P)?.text).toBe('big')
  await type('smaller')
  await flush()
  expect(docWrite).toHaveBeenCalledTimes(2)
  expect(docWrite.mock.calls[1]).toEqual([P, 'smaller', 'h1'])
  expect(hook.result.current.state).toBe('saved')
  expect(drafts.get(P)).toBeNull()
})

test('during a conflict the phone draft follows mine; with no link a choice waits as a draft', async () => {
  const conflict = { ok: false as const, conflict: { text: 'theirs', hash: 'hm', author: 'mira', at: 5 } }
  const docWrite = vi.fn<Write>().mockResolvedValueOnce(conflict).mockResolvedValue({ ok: true, hash: 'h9', mtime: 9 })
  api({ docWrite: docWrite as unknown as NissoApi['docWrite'] })
  const drafts = memoryDrafts()
  let link: (s: 'up' | 'down') => void = () => undefined
  const { hook, type, flush } = mountEditor({
    drafts,
    autosaveMs: 10,
    onLink: (cb) => {
      link = cb
      return () => {}
    }
  })
  await opened(hook)
  await type('mine')
  await flush()
  expect(hook.result.current.state).toBe('conflict')
  expect(drafts.get(P)?.text).toBe('mine')
  await type('mine 2')
  await waitFor(() => expect(drafts.get(P)?.text).toBe('mine 2'))
  act(() => link('down'))
  await act(() => hook.result.current.settle('mine'))
  expect(docWrite).toHaveBeenCalledTimes(1)
  expect(hook.result.current.state).toBe('offline')
  expect(hook.result.current.conflict).not.toBeNull()
  act(() => link('up'))
  expect(hook.result.current.state).toBe('conflict')
  await act(() => hook.result.current.settle('mine'))
  expect(docWrite.mock.calls[1]).toEqual([P, 'mine 2', 'hm'])
  expect(hook.result.current.state).toBe('saved')
  expect(drafts.get(P)).toBeNull()
})

test('a draft from before is offered at opening, and one equal to the file is dropped', async () => {
  api()
  const drafts = memoryDrafts()
  drafts.put(P, { text: TEXT, baseHash: 'h0', at: 1 })
  const a = mountEditor({ drafts })
  await opened(a.hook)
  expect(a.hook.result.current.draft).toBeNull()
  expect(drafts.get(P)).toBeNull()
  a.hook.unmount()

  const { docWrite } = api()
  drafts.put(P, { text: 'from the train', baseHash: 'h1', at: 7 })
  const b = mountEditor({ drafts })
  await opened(b.hook)
  expect(b.hook.result.current.draft).toMatchObject({ text: 'from the train', at: 7 })
  await act(() => b.hook.result.current.takeDraft(true))
  expect(b.ed.text).toBe('from the train')
  expect(docWrite).toHaveBeenCalledWith(P, 'from the train', 'h1')
  expect(drafts.get(P)).toBeNull()
  expect(b.hook.result.current.draft).toBeNull()
})

test('without onMoved (the desktop) a moved or gone notice changes nothing', async () => {
  const { docWrite, emit } = api()
  const { hook, type, flush } = mountEditor()
  await opened(hook)
  type('# Q1 plan\n\nMore\n')
  emit({ path: P, text: '', hash: '', at: 3, movedTo: '/h/Documents/Nisso/b.md' })
  emit({ path: P, text: '', hash: '', at: 3, movedTo: null })
  expect(hook.result.current.writable).toBe(true)
  await flush()
  expect(docWrite).toHaveBeenCalledWith(P, '# Q1 plan\n\nMore\n', 'h1')
})

test('the desktop (keepWhenGone) follows a move, and a gone document stays editable and is saved again', async () => {
  const { docWrite, emit } = api()
  const onMoved = vi.fn()
  const ed = { text: '' }
  const hook = renderHook(() => useDocFile(P, { compose: () => ed.text, onLoad: (t) => void (ed.text = t), onMoved, keepWhenGone: true, autosaveMs: 5 }))
  await opened(hook)
  emit({ path: P, text: '', hash: '', at: 3, movedTo: null })
  expect(onMoved).toHaveBeenCalledWith(null)
  expect(hook.result.current.writable).toBe(true)
  act(() => {
    ed.text = '# Q1 plan\n\nStill here\n'
    hook.result.current.changed()
  })
  await waitFor(() => expect(docWrite).toHaveBeenCalledWith(P, '# Q1 plan\n\nStill here\n', 'h1'))
})

test('moved on the Mac: leaving saves where it is now', async () => {
  const { docWrite, emit } = api()
  const onMoved = vi.fn()
  const ed = { text: '' }
  const hook = renderHook(() => useDocFile(P, { compose: () => ed.text, onLoad: (t) => void (ed.text = t), onMoved }))
  await opened(hook)
  act(() => {
    ed.text = '# Q1 plan\n\nMoved\n'
    hook.result.current.changed()
  })
  emit({ path: P, text: '', hash: '', at: 3, movedTo: '/h/Documents/Nisso/b.md' })
  expect(onMoved).toHaveBeenCalledWith('/h/Documents/Nisso/b.md')
  hook.unmount()
  await waitFor(() => expect(docWrite).toHaveBeenCalledWith('/h/Documents/Nisso/b.md', '# Q1 plan\n\nMoved\n', 'h1'))
  expect(docWrite.mock.calls.some((c) => c[0] === P)).toBe(false)
})

/** A link the test switches; the hook subscribes once. */
function testLink() {
  let cb: (s: 'up' | 'down') => void = () => undefined
  return {
    onLink: (f: (s: 'up' | 'down') => void) => {
      cb = f
      return () => {}
    },
    set: (s: 'up' | 'down') => act(() => cb(s))
  }
}

test('after a reconnect the watch is taken again, a change made meanwhile is loaded, and a later push is applied', async () => {
  const docOpen = vi
    .fn()
    .mockResolvedValueOnce({ path: P, text: TEXT, hash: 'h1', mtime: 1 })
    .mockResolvedValue({ path: P, text: '# Q1 plan\n\nChanged while away\n', hash: 'h5', mtime: 5 })
  const { emit } = api({ docOpen: docOpen as unknown as NissoApi['docOpen'] })
  const l = testLink()
  const { ed, hook } = mountEditor({ drafts: memoryDrafts(), onLink: l.onLink })
  await opened(hook)
  expect(window.nisso.docWatch).toHaveBeenCalledTimes(1)
  // The socket closes (the bridge ends this device's watches), then comes back.
  l.set('down')
  l.set('up')
  await waitFor(() => expect(window.nisso.docWatch).toHaveBeenCalledTimes(2))
  expect(window.nisso.docWatch).toHaveBeenLastCalledWith(P)
  await waitFor(() => expect(ed.text).toBe('# Q1 plan\n\nChanged while away\n'))
  expect(docOpen).toHaveBeenCalledTimes(2)
  expect(hook.result.current.state).toBe('saved')
  // A bot's change after the reconnect arrives and is applied.
  emit({ path: P, text: '# Q1 plan\n\nPushed\n', hash: 'h6', at: 6, author: 'mira' })
  await waitFor(() => expect(ed.text).toBe('# Q1 plan\n\nPushed\n'))
})

test('after a reconnect, unsaved text is not overwritten by the reopened file: its save finds the conflict', async () => {
  const docOpen = vi
    .fn()
    .mockResolvedValueOnce({ path: P, text: TEXT, hash: 'h1', mtime: 1 })
    .mockResolvedValue({ path: P, text: 'theirs', hash: 'h5', mtime: 5 })
  const docWrite = vi.fn<Write>(async () => ({ ok: false, conflict: { text: 'theirs', hash: 'h5', author: 'mira', at: 5 } }))
  api({ docOpen: docOpen as unknown as NissoApi['docOpen'], docWrite: docWrite as unknown as NissoApi['docWrite'] })
  const l = testLink()
  const { ed, hook, type } = mountEditor({ drafts: memoryDrafts(), onLink: l.onLink })
  await opened(hook)
  l.set('down')
  await type('mine, offline')
  l.set('up')
  await waitFor(() => expect(hook.result.current.state).toBe('conflict'))
  expect(ed.text).toBe('mine, offline')
  expect(window.nisso.docWatch).toHaveBeenCalledTimes(2)
})

test('while a draft offer is pending, typing changes nothing: no save, and the draft is neither replaced nor dropped', async () => {
  const { docWrite } = api()
  const drafts = memoryDrafts()
  drafts.put(P, { text: 'from the train', baseHash: 'h1', at: 7 })
  const l = testLink()
  const { hook, type, flush } = mountEditor({ drafts, onLink: l.onLink })
  await opened(hook)
  expect(hook.result.current.draft).not.toBeNull()
  await type('typed over it')
  await flush()
  l.set('down')
  l.set('up')
  expect(docWrite).not.toHaveBeenCalled()
  expect(drafts.get(P)).toMatchObject({ text: 'from the train', baseHash: 'h1', at: 7 })
  hook.unmount()
  await new Promise((r) => setTimeout(r, 10))
  expect(docWrite).not.toHaveBeenCalled()
  expect(drafts.get(P)).toMatchObject({ text: 'from the train', at: 7 })
})

test('undo back to the saved text while offline says saved and drops the draft, also when the link comes up', async () => {
  const { docWrite } = api()
  const drafts = memoryDrafts()
  const l = testLink()
  const { hook, type, flush } = mountEditor({ drafts, onLink: l.onLink })
  await opened(hook)
  l.set('down')
  await type('typo')
  await flush()
  expect(hook.result.current.state).toBe('offline')
  expect(drafts.get(P)?.text).toBe('typo')
  await type(TEXT)
  await flush()
  expect(hook.result.current.state).toBe('saved')
  expect(drafts.get(P)).toBeNull()
  // Typed and undone before any save ran; then the link comes back.
  await type('typo again')
  expect(hook.result.current.state).toBe('offline')
  await type(TEXT)
  await act(async () => l.set('up'))
  await waitFor(() => expect(hook.result.current.state).toBe('saved'))
  expect(drafts.get(P)).toBeNull()
  expect(docWrite).not.toHaveBeenCalled()
})

test('conflictAt changes each time a conflict is raised, and is null without one', async () => {
  const docWrite = vi
    .fn<Write>()
    .mockResolvedValueOnce({ ok: false, conflict: { text: 'theirs', hash: 'h5', author: 'mira', at: 5 } })
    .mockResolvedValueOnce({ ok: false, conflict: { text: 'theirs 2', hash: 'h6', author: 'mira', at: 6 } })
  api({ docWrite: docWrite as unknown as NissoApi['docWrite'] })
  const { hook, type, flush } = mountEditor()
  await opened(hook)
  expect(hook.result.current.conflictAt).toBeNull()
  await type('mine')
  await flush()
  const first = hook.result.current.conflictAt
  expect(first).toEqual(expect.any(Number))
  // Choosing mine meets yet another change: asked again.
  await act(() => hook.result.current.settle('mine'))
  expect(hook.result.current.state).toBe('conflict')
  expect(hook.result.current.conflictAt).toEqual(expect.any(Number))
  expect(hook.result.current.conflictAt).not.toBe(first)
  await act(() => hook.result.current.settle('theirs'))
  expect(hook.result.current.conflictAt).toBeNull()
})
