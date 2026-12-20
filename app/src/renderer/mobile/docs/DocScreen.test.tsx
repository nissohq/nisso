import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { DocWriteResult } from '../../../shared/docs'
import type { NissoApi } from '../../../shared/ipc'
import { encodeError } from '../../../shared/i18n/errors'
import type { DraftStore } from '../../docs/useDocFile'
import type { DocChange } from '../../../shared/docs'
import { TextSelection } from '@milkdown/kit/prose/state'
import { DocEngine } from '../../docs/engine'
import { DocScreen, type DocMessage } from './DocScreen'
import { localDrafts, type DraftStorage } from './drafts'

const P = '/h/Documents/Nisso/acme/q1.md'
const TEXT = '# Q1 plan\n\nGoals\n'

type Write = (path: string, text: string, base: string | null) => Promise<DocWriteResult>

function api(text = TEXT, over: Partial<NissoApi> = {}) {
  const docWrite = vi.fn<Write>(async () => ({ ok: true, hash: 'h2', mtime: 2 }))
  window.nisso = {
    docOpen: vi.fn(async () => ({ path: P, text, hash: 'h1', mtime: 1 })),
    docWrite,
    docStash: vi.fn(async () => null),
    docVersions: vi.fn(async () => []),
    docWatch: vi.fn(async () => {}),
    docUnwatch: vi.fn(async () => {}),
    docImage: vi.fn(async () => null),
    docLinks: vi.fn(async () => ({ incoming: [], outgoing: [] })),
    onDocChanged: () => () => {},
    onDocPresence: () => () => {},
    bots: vi.fn(async () => []),
    botProfiles: vi.fn(async () => []),
    ...over
  } as unknown as NissoApi
  return { docWrite: (over.docWrite as unknown as typeof docWrite) ?? docWrite }
}

/** A Storage stand-in; `full` makes every write fail as a full storage does. */
function memoryStorage(full = false): DraftStorage & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return {
    map,
    get length() {
      return map.size
    },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (full) throw new DOMException('full', 'QuotaExceededError')
      map.set(k, v)
    },
    removeItem: (k: string) => void map.delete(k)
  }
}

/** The link to the Mac, switched by the test. */
function link(start: 'up' | 'down' = 'up') {
  const cbs = new Set<(s: 'up' | 'down') => void>()
  let now = start
  return {
    onLink: (cb: (s: 'up' | 'down') => void) => {
      cbs.add(cb)
      cb(now)
      return () => void cbs.delete(cb)
    },
    set: (s: 'up' | 'down') =>
      act(() => {
        now = s
        for (const cb of cbs) cb(s)
      })
  }
}

function open(drafts: DraftStore, l = link()) {
  return render(<DocScreen path={P} drafts={drafts} onLink={l.onLink} onBack={() => {}} />)
}

const title = () => screen.findByRole('textbox', { name: 'Title' })
async function opened(value = 'Q1 plan') {
  const t = await title()
  await waitFor(() => expect(t).toHaveValue(value))
  await screen.findByText('Saved')
  return t
}

function hide() {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
  document.dispatchEvent(new Event('visibilitychange'))
}

afterEach(() => {
  delete (document as unknown as Record<string, unknown>).visibilityState
  delete window.ReactNativeWebView
})

test('typing and hiding the page saves at once', async () => {
  const { docWrite } = api()
  open(localDrafts(memoryStorage()))
  const t = await opened()
  fireEvent.change(t, { target: { value: 'Q1 goals' } })
  expect(docWrite).not.toHaveBeenCalled()
  hide()
  // Not the autosave a second later: at once.
  await waitFor(() => expect(docWrite).toHaveBeenCalledWith(P, '# Q1 goals\n\nGoals\n', 'h1'), { timeout: 300 })
})

test('offline typing, unmount, open again offers the draft', async () => {
  const offline = { on: false }
  const docWrite = vi.fn<Write>(async () => {
    if (offline.on) throw new Error('offline')
    return { ok: true, hash: 'h2', mtime: 2 }
  })
  api(TEXT, { docWrite: docWrite as unknown as NissoApi['docWrite'] })
  const storage = memoryStorage()
  const l = link()
  open(localDrafts(storage), l)
  const t = await opened()
  offline.on = true
  l.set('down')
  fireEvent.change(t, { target: { value: 'Q1 goals' } })
  expect(await screen.findByText('Not saved – kept on the phone')).toBeInTheDocument()
  cleanup()
  await new Promise((r) => setTimeout(r, 10))
  expect(storage.map.get(`nisso.draft.${P}`)).toContain('Q1 goals')

  // Back online, opened again: the draft is offered, and kept it is saved against the hash it was based on.
  offline.on = false
  docWrite.mockClear()
  open(localDrafts(storage))
  await opened()
  expect(await screen.findByText(/^Unsaved version: /)).toBeInTheDocument()
  expect(docWrite).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
  await waitFor(() => expect(docWrite).toHaveBeenCalledWith(P, '# Q1 goals\n\nGoals\n', 'h1'))
  await waitFor(() => expect(storage.map.has(`nisso.draft.${P}`)).toBe(false))
  expect(screen.queryByText(/^Unsaved version: /)).toBeNull()
})

test('a draft equal to the file is dropped silently', async () => {
  api()
  const storage = memoryStorage()
  const drafts = localDrafts(storage)
  drafts.put(P, { text: TEXT, baseHash: 'h0', at: 1 })
  open(drafts)
  await opened()
  expect(screen.queryByText(/^Unsaved version: /)).toBeNull()
  expect(storage.map.has(`nisso.draft.${P}`)).toBe(false)
})

test('full storage says so and keeps the text on screen', async () => {
  api()
  const l = link()
  open(localDrafts(memoryStorage(true)), l)
  const t = await opened()
  l.set('down')
  fireEvent.change(t, { target: { value: 'Q1 goals' } })
  hide()
  expect(await screen.findByText(/no room on the phone/)).toBeInTheDocument()
  expect(t).toHaveValue('Q1 goals')
})

test('the toolbar\'s checkbox writes "- [ ] "', async () => {
  const { docWrite } = api('# Q1 plan\n\nBuy milk\n')
  open(localDrafts(memoryStorage()))
  await opened()
  await waitFor(() => expect(document.querySelector('.doc-prose')?.textContent).toContain('Buy milk'))
  const box = await screen.findByRole('button', { name: 'To-do' })
  await waitFor(() => expect(document.querySelector('.doc-prose')?.getAttribute('contenteditable')).toBe('true'))
  fireEvent.click(box)
  hide()
  await waitFor(() => expect(docWrite).toHaveBeenCalled())
  expect(docWrite.mock.calls.at(-1)![1]).toBe('# Q1 plan\n\n- [ ] Buy milk\n')
})

test('embedded: only the writing surface, every change told to the app, its commands run', async () => {
  const { docWrite } = api('# Q1 plan\n\nBuy milk\n')
  const said: DocMessage[] = []
  window.ReactNativeWebView = { postMessage: (m: string) => void said.push(JSON.parse(m)) }
  render(<DocScreen path={P} embed drafts={localDrafts(memoryStorage())} onLink={link().onLink} />)
  await waitFor(() => expect(said.at(-1)).toMatchObject({ kind: 'doc', state: 'saved', title: 'Q1 plan', conflict: false, draft: null }))
  await waitFor(() => expect(document.querySelector('.doc-prose')?.getAttribute('contenteditable')).toBe('true'))
  expect(document.querySelector('.m-bar, .m-doc-tools')).toBeNull()
  await act(() => window.nissoDoc!.run('check'))
  await waitFor(() => expect(said.at(-1)?.marks).toContain('check'))
  expect(said.at(-1)?.canUndo).toBe(true)
  await act(() => window.nissoDoc!.run('flush'))
  expect(docWrite).toHaveBeenLastCalledWith(P, '# Q1 plan\n\n- [ ] Buy milk\n', 'h1')
  // Outside a table, and with no block below, these change nothing.
  await act(() => window.nissoDoc!.run('table:rowBelow'))
  await act(() => window.nissoDoc!.run('moveBlock:1'))
  cleanup()
  expect(window.nissoDoc).toBeUndefined()
})

test('embedded: dictated text goes in at the cursor as one undo step, and not into a read-only document', async () => {
  const { docWrite } = api('# Q1 plan\n\nGoals\n')
  const said: DocMessage[] = []
  window.ReactNativeWebView = { postMessage: (m: string) => void said.push(JSON.parse(m)) }
  render(<DocScreen path={P} embed drafts={localDrafts(memoryStorage())} onLink={link().onLink} />)
  await waitFor(() => expect(said.at(-1)).toMatchObject({ state: 'saved' }))
  await waitFor(() => expect(document.querySelector('.doc-prose')?.getAttribute('contenteditable')).toBe('true'))
  await act(() => window.nissoDoc!.run('text:buy milk: two'))
  await act(() => window.nissoDoc!.run('flush'))
  // At the end of the text, spaced as the desktop's dictation spaces it.
  expect(docWrite.mock.calls.at(-1)![1]).toBe('# Q1 plan\n\nGoals buy milk: two\n')
  // One step back takes all of it.
  await act(() => window.nissoDoc!.run('undo'))
  await act(() => window.nissoDoc!.run('flush'))
  expect(docWrite.mock.calls.at(-1)![1]).toBe('# Q1 plan\n\nGoals\n')
  cleanup()

  const outside = api(TEXT, {
    docOpen: vi.fn(async () => ({ path: P, text: TEXT, hash: 'h1', mtime: 1, readOnly: true, notice: encodeError('docs.outside') })) as unknown as NissoApi['docOpen']
  })
  said.length = 0
  render(<DocScreen path={P} embed drafts={localDrafts(memoryStorage())} onLink={link().onLink} />)
  await waitFor(() => expect(said.at(-1)).toMatchObject({ state: 'readonly' }))
  await act(() => window.nissoDoc!.run('text:not here'))
  await act(() => window.nissoDoc!.run('flush'))
  expect(outside.docWrite).not.toHaveBeenCalled()
  expect(document.querySelector('.doc-prose')?.textContent).not.toContain('not here')
})

test('text typed while the link is silently dead is kept as a draft before the page closes', async () => {
  // The link looks up, but no answer ever comes.
  const docWrite = vi.fn<Write>(() => new Promise(() => {}))
  api(TEXT, { docWrite: docWrite as unknown as NissoApi['docWrite'] })
  const storage = memoryStorage()
  open(localDrafts(storage))
  const t = await opened()
  fireEvent.change(t, { target: { value: 'Q1 goals' } })
  hide()
  await waitFor(() => expect(docWrite).toHaveBeenCalled())
  // Kept already, before any answer: the page may be gone the next moment.
  expect(storage.map.get(`nisso.draft.${P}`)).toContain('Q1 goals')
  // More typed while that write hangs is kept too.
  fireEvent.change(t, { target: { value: 'Q1 goals and more' } })
  hide()
  expect(storage.map.get(`nisso.draft.${P}`)).toContain('Q1 goals and more')
  cleanup()

  api()
  open(localDrafts(storage))
  await opened()
  expect(await screen.findByText(/^Unsaved version: /)).toBeInTheDocument()
})

test('a file outside the document folders opens read-only with the sentence, and nothing is saved', async () => {
  const { docWrite } = api(TEXT, {
    docOpen: vi.fn(async () => ({ path: P, text: TEXT, hash: 'h1', mtime: 1, readOnly: true, notice: encodeError('docs.outside') })) as unknown as NissoApi['docOpen']
  })
  const docSaveImage = vi.fn(async () => 'a.png')
  window.nisso = { ...window.nisso, docSaveImage } as unknown as NissoApi
  const storage = memoryStorage()
  render(<DocScreen path={P} embed drafts={localDrafts(storage)} onLink={link().onLink} />)
  render(<DocScreen path={P} drafts={localDrafts(storage)} onLink={link().onLink} />)
  expect(await screen.findByText('This location is outside Documents.')).toBeInTheDocument()
  const titles = await screen.findAllByRole('textbox', { name: 'Title' })
  for (const t of titles) expect(t).toHaveAttribute('readonly')
  expect(screen.queryByRole('toolbar')).toBeNull()
  fireEvent.change(titles[1], { target: { value: 'Q1 goals' } })
  hide()
  await act(() => window.nissoDoc!.image('a.png', btoa('png')))
  await new Promise((r) => setTimeout(r, 20))
  expect(docWrite).not.toHaveBeenCalled()
  expect(docSaveImage).not.toHaveBeenCalled()
  expect(storage.map.size).toBe(0)
})

test('while a draft from before is offered nothing can be typed over it, on the page and embedded', async () => {
  const { docWrite } = api()
  const storage = memoryStorage()
  const drafts = localDrafts(storage)
  drafts.put(P, { text: '# Q1 plan\n\nFrom the train\n', baseHash: 'h1', at: 7 })
  const view = open(drafts)
  const t = await opened()
  expect(await screen.findByText(/^Unsaved version: /)).toBeInTheDocument()
  expect(t).toHaveAttribute('readonly')
  expect(document.querySelector('.doc-prose')?.getAttribute('contenteditable')).toBe('false')
  expect(screen.queryByRole('toolbar')).toBeNull()
  fireEvent.change(t, { target: { value: 'Typed over' } })
  hide()
  await new Promise((r) => setTimeout(r, 20))
  expect(docWrite).not.toHaveBeenCalled()
  expect(storage.map.get(`nisso.draft.${P}`)).toContain('From the train')
  // Kept: then it can be written.
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
  await waitFor(() => expect(document.querySelector('.doc-prose')?.getAttribute('contenteditable')).toBe('true'))
  expect(t).not.toHaveAttribute('readonly')
  view.unmount()

  // Embedded: the app's commands and dictation do not reach the text while it is offered.
  const said: DocMessage[] = []
  window.ReactNativeWebView = { postMessage: (m: string) => void said.push(JSON.parse(m)) }
  docWrite.mockClear()
  drafts.put(P, { text: '# Q1 plan\n\nFrom the train\n', baseHash: 'h1', at: 8 })
  render(<DocScreen path={P} embed drafts={drafts} onLink={link().onLink} />)
  await waitFor(() => expect(said.at(-1)).toMatchObject({ state: 'saved', draft: { at: 8 } }))
  await act(() => window.nissoDoc!.run('text:dictated'))
  await act(() => window.nissoDoc!.run('check'))
  await act(() => window.nissoDoc!.run('flush'))
  expect(docWrite).not.toHaveBeenCalled()
  expect(document.querySelector('.doc-prose')?.textContent).not.toContain('dictated')
  expect(storage.map.get(`nisso.draft.${P}`)).toContain('From the train')
})

test('embedded: a failed photo and a full storage are told to the app as a notice; each conflict has its own conflictAt', async () => {
  let push: (c: DocChange) => void = () => {}
  const docSaveImage = vi.fn(async () => {
    throw new Error('The picture could not be saved.')
  })
  api(TEXT, {
    docSaveImage,
    onDocChanged: ((cb: (c: DocChange) => void) => {
      push = cb
      return () => {}
    }) as unknown as NissoApi['onDocChanged']
  } as unknown as Partial<NissoApi>)
  const said: DocMessage[] = []
  window.ReactNativeWebView = { postMessage: (m: string) => void said.push(JSON.parse(m)) }
  const l = link()
  render(<DocScreen path={P} embed drafts={localDrafts(memoryStorage(true))} onLink={l.onLink} />)
  await waitFor(() => expect(said.at(-1)).toMatchObject({ state: 'saved', notice: null, conflictAt: null }))
  await waitFor(() => expect(document.querySelector('.doc-prose')?.getAttribute('contenteditable')).toBe('true'))
  await act(() => window.nissoDoc!.image('a.png', btoa('png')))
  await waitFor(() => expect(said.at(-1)?.notice).toBe('The picture could not be saved.'))
  // Full storage: no room for the draft.
  const t = screen.getByRole('textbox', { name: 'Title' })
  l.set('down')
  fireEvent.change(t, { target: { value: 'Q1 goals' } })
  hide()
  await waitFor(() => expect(said.at(-1)?.notice).toMatch(/no room on the phone/))
  l.set('up')
  // Two conflicts, two values.
  act(() => push({ path: P, text: 'theirs', hash: 'h7', at: 7, author: 'mira' }))
  await waitFor(() => expect(said.at(-1)).toMatchObject({ conflict: true, conflictAt: expect.any(Number) }))
  const first = said.at(-1)!.conflictAt
  act(() => push({ path: P, text: 'theirs again', hash: 'h8', at: 8, author: 'mira' }))
  await waitFor(() => expect(said.at(-1)!.conflictAt).not.toBe(first))
  expect(said.at(-1)!.conflict).toBe(true)
})

describe('the document\'s menu', () => {
  const menu = () => fireEvent.click(screen.getByRole('button', { name: 'More' }))

  test('delete asks, names the Trash, and goes back to the list', async () => {
    const docTrash = vi.fn(async () => {})
    const { docWrite } = api(TEXT, { docTrash })
    const onBack = vi.fn()
    const storage = memoryStorage()
    render(<DocScreen path={P} drafts={localDrafts(storage)} onLink={link().onLink} onBack={onBack} />)
    const t = await opened()
    fireEvent.change(t, { target: { value: 'Q1 goals' } })
    menu()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    const ask = screen.getByRole('alertdialog')
    expect(ask).toHaveTextContent("q1.md? It goes to the Mac's Trash")
    expect(docTrash).not.toHaveBeenCalled()
    fireEvent.click(within(ask).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(onBack).toHaveBeenCalled())
    // What was typed is saved first; then the file goes.
    expect(docWrite).toHaveBeenCalledWith(P, '# Q1 goals\n\nGoals\n', 'h1')
    expect(docTrash).toHaveBeenCalledWith([P])
    expect(docWrite.mock.invocationCallOrder[0]).toBeLessThan(docTrash.mock.invocationCallOrder[0])
    expect(storage.map.size).toBe(0)
  })

  test('cancelling the question deletes nothing', async () => {
    const docTrash = vi.fn(async () => {})
    api(TEXT, { docTrash })
    const onBack = vi.fn()
    render(<DocScreen path={P} drafts={localDrafts(memoryStorage())} onLink={link().onLink} onBack={onBack} />)
    await opened()
    menu()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(docTrash).not.toHaveBeenCalled()
    expect(onBack).not.toHaveBeenCalled()
  })

  test('the open document moved on the Mac goes on under its new path or says that it is gone', async () => {
    let push: (c: DocChange) => void = () => {}
    const { docWrite } = api(TEXT, {
      onDocChanged: ((cb: (c: DocChange) => void) => {
        push = cb
        return () => {}
      }) as unknown as NissoApi['onDocChanged']
    })
    const onRenamed = vi.fn()
    const storage = memoryStorage()
    const view = render(<DocScreen path={P} drafts={localDrafts(storage)} onLink={link().onLink} onBack={() => {}} onRenamed={onRenamed} />)
    const t = await opened()
    // Moved: what was typed is saved where the file is now, then the screen goes on there.
    fireEvent.change(t, { target: { value: 'Q1 goals' } })
    const to = '/h/Documents/Nisso/archive/q1.md'
    act(() => push({ path: P, text: '', hash: '', at: 3, movedTo: to }))
    await waitFor(() => expect(onRenamed).toHaveBeenCalledWith(to))
    expect(docWrite).toHaveBeenCalledWith(to, '# Q1 goals\n\nGoals\n', 'h1')
    expect(docWrite.mock.calls.some((c) => c[0] === P)).toBe(false)
    view.unmount()

    // Gone: it says so, and nothing is saved any more (a save would make the file again); the text is kept.
    docWrite.mockClear()
    render(<DocScreen path={P} drafts={localDrafts(storage)} onLink={link().onLink} onBack={() => {}} onRenamed={onRenamed} />)
    const t2 = await opened()
    fireEvent.change(t2, { target: { value: 'Q1 again' } })
    act(() => push({ path: P, text: '', hash: '', at: 4, movedTo: null }))
    expect(await screen.findByText('This document is no longer here: it was moved or deleted on the Mac.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Back to the list' })).toBeInTheDocument()
    expect(t2).toHaveValue('Q1 again')
    expect(t2).toHaveAttribute('readonly')
    hide()
    await new Promise((r) => setTimeout(r, 1200))
    expect(docWrite).not.toHaveBeenCalled()
    expect(storage.map.get(`nisso.draft.${P}`)).toContain('Q1 again')
  })

  test('offline edit, the file trashed on the Mac meanwhile, link up: nothing is written at the old path, the draft is kept, it says it is gone', async () => {
    // The Mac refuses a save with a base hash to a file that is no longer there (the bridge's phone path).
    const docWrite = vi.fn<Write>(async () => {
      throw new Error(encodeError('docs.gone'))
    })
    api(TEXT, { docWrite: docWrite as unknown as NissoApi['docWrite'] })
    const storage = memoryStorage()
    const l = link()
    render(<DocScreen path={P} drafts={localDrafts(storage)} onLink={l.onLink} onBack={() => {}} />)
    const t = await opened()
    l.set('down')
    fireEvent.change(t, { target: { value: 'Q1 offline' } })
    expect(await screen.findByText('Not saved – kept on the phone')).toBeInTheDocument()
    // The trash's push never reached the phone. The link comes back: the draft goes, and is refused.
    l.set('up')
    expect(await screen.findByText('This document is no longer here: it was moved or deleted on the Mac.')).toBeInTheDocument()
    expect(docWrite).toHaveBeenCalledTimes(1)
    expect(t).toHaveAttribute('readonly')
    expect(t).toHaveValue('Q1 offline')
    expect(storage.map.get(`nisso.draft.${P}`)).toContain('Q1 offline')
    // Nothing more is tried.
    hide()
    await new Promise((r) => setTimeout(r, 1200))
    expect(docWrite).toHaveBeenCalledTimes(1)
  })

  test('embedded: a move and a gone are told to the app, with no back button', async () => {
    let push: (c: DocChange) => void = () => {}
    api(TEXT, {
      onDocChanged: ((cb: (c: DocChange) => void) => {
        push = cb
        return () => {}
      }) as unknown as NissoApi['onDocChanged']
    })
    const said: DocMessage[] = []
    window.ReactNativeWebView = { postMessage: (m: string) => void said.push(JSON.parse(m)) }
    render(<DocScreen path={P} embed drafts={localDrafts(memoryStorage())} onLink={link().onLink} onRenamed={() => {}} />)
    await waitFor(() => expect(said.at(-1)).toMatchObject({ state: 'saved', movedTo: null, gone: false }))
    act(() => push({ path: P, text: '', hash: '', at: 3, movedTo: '/h/Documents/Nisso/b.md' }))
    await waitFor(() => expect(said.at(-1)).toMatchObject({ movedTo: '/h/Documents/Nisso/b.md', gone: false }))
    act(() => push({ path: P, text: '', hash: '', at: 4, movedTo: null }))
    await waitFor(() => expect(said.at(-1)).toMatchObject({ gone: true, state: 'readonly' }))
    expect(screen.queryByRole('button', { name: 'Back to the list' })).toBeNull()
  })

  test('another document moved on the Mac is not this one', async () => {
    let push: (c: DocChange) => void = () => {}
    api(TEXT, {
      onDocChanged: ((cb: (c: DocChange) => void) => {
        push = cb
        return () => {}
      }) as unknown as NissoApi['onDocChanged']
    })
    const onRenamed = vi.fn()
    render(<DocScreen path={P} drafts={localDrafts(memoryStorage())} onLink={link().onLink} onBack={() => {}} onRenamed={onRenamed} />)
    await opened()
    act(() => push({ path: '/h/Documents/Nisso/other.md', text: '', hash: '', at: 3, movedTo: null }))
    act(() => push({ path: '/h/Documents/Nisso/other.md', text: '', hash: '', at: 3, movedTo: '/x.md' }))
    expect(onRenamed).not.toHaveBeenCalled()
    expect(screen.queryByText(/no longer here/)).toBeNull()
  })

  test('moving it from the phone goes on under its new path', async () => {
    const docMove = vi.fn(async (paths: string[], dest: string) => paths.map((p) => `${dest}/${p.split('/').pop()}`))
    api(TEXT, {
      docMove,
      docsPlaces: vi.fn(async () => [{ label: 'Nisso documents', path: '/h/Documents/Nisso' }]),
      docsList: vi.fn(async (dir: string) => ({
        entries: dir === '/h/Documents/Nisso' ? [{ name: 'acme', path: '/h/Documents/Nisso/acme', isDir: true, hidden: false }, { name: 'archive', path: '/h/Documents/Nisso/archive', isDir: true, hidden: false }] : []
      }))
    } as unknown as Partial<NissoApi>)
    const onRenamed = vi.fn()
    render(<DocScreen path={P} drafts={localDrafts(memoryStorage())} onLink={link().onLink} onBack={() => {}} onRenamed={onRenamed} />)
    await opened()
    menu()
    fireEvent.click(screen.getByRole('button', { name: 'Move' }))
    // It starts in its own folder: moving there is not offered.
    const here = await screen.findByRole('button', { name: 'Move here' })
    expect(here).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Up one level' }))
    fireEvent.click(await screen.findByRole('button', { name: 'archive' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Move here' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Move here' }))
    await waitFor(() => expect(onRenamed).toHaveBeenCalledWith('/h/Documents/Nisso/archive/q1.md'))
    expect(docMove).toHaveBeenCalledWith([P], '/h/Documents/Nisso/archive')
  })

  test('a PDF that fails says so', async () => {
    const docPdf = vi.fn(async () => {
      throw new Error(encodeError('docs.pdfTooLarge'))
    })
    api(TEXT, { docPdf } as unknown as Partial<NissoApi>)
    render(<DocScreen path={P} drafts={localDrafts(memoryStorage())} onLink={link().onLink} onBack={() => {}} />)
    await opened()
    menu()
    fireEvent.click(screen.getByRole('button', { name: 'PDF' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/^The PDF failed: /)
    expect(docPdf).toHaveBeenCalledWith(P, expect.stringContaining('<h1>Q1 plan</h1>'))
  })

  test('a PDF made by the Mac goes to the phone\'s share sheet, else it is a download', async () => {
    const docPdf = vi.fn(async () => new Uint8Array([37, 80, 68, 70]))
    api(TEXT, { docPdf } as unknown as Partial<NissoApi>)
    const share = vi.fn(async () => {})
    const nav = navigator as unknown as Record<string, unknown>
    nav.share = share
    nav.canShare = () => true
    URL.createObjectURL = vi.fn(() => 'blob:pdf')
    URL.revokeObjectURL = vi.fn()
    try {
      render(<DocScreen path={P} drafts={localDrafts(memoryStorage())} onLink={link().onLink} onBack={() => {}} />)
      await opened()
      menu()
      fireEvent.click(screen.getByRole('button', { name: 'PDF' }))
      await waitFor(() => expect(share).toHaveBeenCalled())
      const file = (share.mock.calls[0] as unknown as [{ files: File[] }])[0].files[0]
      expect(file.name).toBe('q1.pdf')
      expect(file.type).toBe('application/pdf')
      // No share sheet: a download link.
      delete nav.share
      delete nav.canShare
      fireEvent.click(screen.getByRole('button', { name: 'PDF' }))
      expect(await screen.findByRole('link', { name: 'Download the PDF' })).toHaveAttribute('download', 'q1.pdf')
    } finally {
      delete nav.share
      delete nav.canShare
    }
  })
})

describe('tables and blocks on the phone', () => {
  const engines: DocEngine[] = []
  beforeEach(() => {
    const load = DocEngine.prototype.load
    vi.spyOn(DocEngine.prototype, 'load').mockImplementation(function (this: DocEngine, body: string) {
      engines.push(this)
      return load.call(this, body)
    })
  })
  afterEach(() => vi.restoreAllMocks())

  test('in a table the toolbar is the table\'s; a block\'s menu moves it', async () => {
    const { docWrite } = api('# Q1 plan\n\nFirst\n\n| A | B |\n| - | - |\n| 1 | 2 |\n')
    render(<DocScreen path={P} drafts={localDrafts(memoryStorage())} onLink={link().onLink} onBack={() => {}} />)
    await opened()
    await waitFor(() => expect(document.querySelector('.doc-prose')?.getAttribute('contenteditable')).toBe('true'))
    // The cursor into the cell "1".
    const view = engines.at(-1)!.view!
    let at = -1
    view.state.doc.descendants((n, pos) => {
      if (at < 0 && n.isText && n.text === '1') at = pos
    })
    act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at))))
    const bar = await screen.findByRole('toolbar', { name: 'Table' })
    expect(within(bar).getByRole('button', { name: 'Row above' })).toBeEnabled()
    fireEvent.click(within(bar).getByRole('button', { name: 'Delete column' }))
    // Back in the text: the usual toolbar, and the block's menu.
    act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2))))
    fireEvent.click(await screen.findByRole('button', { name: 'Block' }))
    const sheet = screen.getByRole('menu', { name: 'Block' })
    expect(within(sheet).getByRole('menuitem', { name: 'Move up' })).toBeDisabled()
    fireEvent.click(within(sheet).getByRole('menuitem', { name: 'Move down' }))
    hide()
    await waitFor(() => expect(docWrite).toHaveBeenCalled())
    expect(docWrite.mock.calls.at(-1)![1]).toBe('# Q1 plan\n\n| B |\n| - |\n| 2 |\n\nFirst\n')
  })
})
