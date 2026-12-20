import { createPaneStore, type PaneTab } from './store'

function memStorage(): Storage {
  const m = new Map<string, string>()
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, String(v)),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
    key: (i) => [...m.keys()][i] ?? null,
    get length() {
      return m.size
    }
  }
}

const file = (path: string) => ({ kind: 'file' as const, path, title: path.split('/').pop()! })
const activeTab = (s: ReturnType<typeof createPaneStore>): PaneTab | null => {
  const st = s.getState()
  return st.tabs.find((t) => t.id === st.active) ?? null
}

test('open adds a tab to the strip and selects it', () => {
  const s = createPaneStore(null)
  s.open(file('/a.md'))
  s.open(file('/b.md'))
  const st = s.getState()
  expect(st.tabs.map((t) => t.title)).toEqual(['a.md', 'b.md'])
  expect(activeTab(s)?.title).toBe('b.md')
})

test('reopening the same thing focuses the existing tab (dedup), never a second one', () => {
  const s = createPaneStore(null)
  s.open(file('/a.md'))
  s.open(file('/b.md'))
  s.open(file('/a.md'))
  expect(s.getState().tabs).toHaveLength(2)
  expect(activeTab(s)?.title).toBe('a.md')
  s.open({ kind: 'url', url: 'https://x.test/', title: 'x' })
  s.open({ kind: 'url', url: 'https://x.test/', title: 'x' })
  expect(s.getState().tabs).toHaveLength(3)
})

test('the legacy newColumn option is accepted but only ever opens a tab (no split)', () => {
  const s = createPaneStore(null)
  s.open(file('/a'))
  s.open(file('/b'), { newColumn: true })
  s.open(file('/c'), { newColumn: true })
  expect(s.getState().tabs.map((t) => t.title)).toEqual(['a', 'b', 'c'])
  expect(activeTab(s)?.title).toBe('c')
})

test('closing the last tab clears the selection (the section page shows)', () => {
  const s = createPaneStore(null)
  s.open(file('/a'))
  s.open(file('/b'))
  s.close(s.getState().tabs[1].id)
  expect(s.getState().tabs).toHaveLength(1)
  expect(activeTab(s)?.title).toBe('a')
  s.close(s.getState().tabs[0].id)
  expect(s.getState().tabs).toHaveLength(0)
  expect(s.getState().active).toBeNull()
})

test('closing the active tab selects its neighbour (right, else left)', () => {
  const s = createPaneStore(null)
  s.open(file('/a'))
  s.open(file('/b'))
  s.open(file('/c'))
  const b = s.getState().tabs[1]
  s.focus(b.id)
  s.close(b.id)
  expect(activeTab(s)?.title).toBe('c')
  s.close(s.getState().tabs[1].id)
  expect(activeTab(s)?.title).toBe('a')
})

test('deselect shows the section page without closing tabs; focus reselects', () => {
  const s = createPaneStore(null)
  s.open(file('/a'))
  s.deselect()
  expect(s.getState().active).toBeNull()
  expect(s.getState().tabs).toHaveLength(1)
  s.focus(s.getState().tabs[0].id)
  expect(activeTab(s)?.title).toBe('a')
})

test('persists tabs and restores them', () => {
  const storage = memStorage()
  const s = createPaneStore(storage)
  s.open(file('/a'))
  s.open({ kind: 'item', itemKey: 'cron:j:r', title: 'Daily' })
  const again = createPaneStore(storage)
  expect(again.getState().tabs).toHaveLength(2)
  expect(again.getState().tabs[1]).toMatchObject({ kind: 'item', itemKey: 'cron:j:r', title: 'Daily' })
  expect(activeTab(again)?.title).toBe('Daily')
})

test('migrates the legacy right-pane (columns) storage format into a flat tab list', () => {
  const storage = memStorage()
  storage.setItem(
    'nisso.pane.v1',
    JSON.stringify({
      columns: [
        { id: 'c1', active: 'a', tabs: [{ id: 'a', kind: 'file', path: '/a', title: 'a' }] },
        { id: 'c2', active: 'b', tabs: [{ id: 'b', kind: 'file', path: '/b', title: 'b' }] }
      ],
      activeColumn: 'c2',
      widths: []
    })
  )
  const s = createPaneStore(storage)
  expect(s.getState().tabs.map((t) => t.title)).toEqual(['a', 'b'])
})

test('broken storage is ignored', () => {
  const storage = memStorage()
  storage.setItem('nisso.pane.v1', '{nope')
  expect(createPaneStore(storage).getState().tabs).toEqual([])
  const throwing = { getItem: () => { throw new Error('x') }, setItem: () => { throw new Error('x') } } as unknown as Storage
  const s = createPaneStore(throwing)
  expect(() => s.open(file('/a'))).not.toThrow()
})

test('closeWhere drops matching tabs and retitle renames', () => {
  const s = createPaneStore(null)
  s.open({ kind: 'item', itemKey: 'k1', title: 'One' })
  s.open({ kind: 'task', board: 'main', taskId: 't1', title: 'Task' })
  const task = activeTab(s)!
  s.retitle(task.id, 'Report')
  expect(activeTab(s)?.title).toBe('Report')
  s.closeWhere((t) => t.kind === 'item')
  expect(s.getState().tabs).toHaveLength(1)
  expect(s.getState().tabs[0].title).toBe('Report')
})

test('closeWhere keeps the section page shown (active stays null) when the active tab was not removed', () => {
  const s = createPaneStore(null)
  s.open({ kind: 'item', itemKey: 'k1', title: 'One' })
  s.open({ kind: 'item', itemKey: 'k2', title: 'Two' })
  s.deselect() // on the section page, no tab shown
  expect(s.getState().active).toBeNull()
  s.closeWhere((t) => t.kind === 'item' && t.itemKey === 'k1')
  expect(s.getState().tabs.map((t) => t.title)).toEqual(['Two'])
  expect(s.getState().active).toBeNull() // the section page is not replaced by a tab
})

test('subscribers are notified on change', () => {
  const s = createPaneStore(null)
  const cb = vi.fn()
  const off = s.subscribe(cb)
  s.open(file('/a'))
  expect(cb).toHaveBeenCalledTimes(1)
  off()
  s.open(file('/b'))
  expect(cb).toHaveBeenCalledTimes(1)
})

test('reopening a task keeps its loaded title', () => {
  const s = createPaneStore(null)
  s.open({ kind: 'task', board: 'main', taskId: 't1', title: 'Task' })
  const t = activeTab(s)!
  s.retitle(t.id, 'Report')
  s.open({ kind: 'file', path: '/a', title: 'a' })
  s.open({ kind: 'task', board: 'main', taskId: 't1', title: 'Task' })
  expect(activeTab(s)).toMatchObject({ id: t.id, title: 'Report' })
})

test('snippet and image tabs open and focus like others but are not persisted', () => {
  const storage = memStorage()
  const s = createPaneStore(storage)
  s.open(file('/a.md'))
  s.open({ kind: 'snippet', title: 'HTML · 20 line', code: '<p>x</p>', language: 'html' })
  s.open({ kind: 'image', title: 'picture.png', dataUrl: 'data:image/png;base64,AAAA' })
  s.open({ kind: 'snippet', title: 'HTML · 20 line', code: '<p>x</p>', language: 'html' })
  expect(s.getState().tabs.map((t) => t.kind)).toEqual(['file', 'snippet', 'image'])
  expect(activeTab(s)?.kind).toBe('snippet')
  const saved = storage.getItem('nisso.pane.v1')!
  expect(saved).not.toContain('<p>x</p>')
  expect(saved).not.toContain('data:image')
  const restored = createPaneStore(storage).getState()
  expect(restored.tabs.map((t) => t.title)).toEqual(['a.md'])
  expect(restored.active).toBe(restored.tabs[0].id)
})

const chat = (sessionId: string) => ({ kind: 'chat' as const, title: 'X', sessionId, profile: 'nim' })

test('same chat focuses existing tab', () => {
  const s = createPaneStore(null)
  s.open(chat('s1'))
  s.open(file('/a'))
  s.open(chat('s1'))
  expect(s.getState().tabs).toHaveLength(2)
  expect(activeTab(s)).toMatchObject({ kind: 'chat', sessionId: 's1' })
})

test('different session is a different tab', () => {
  const s = createPaneStore(null)
  s.open(chat('s1'))
  s.open(chat('s2'))
  expect(s.getState().tabs).toHaveLength(2)
})

test('chat tab persists and restores', () => {
  const storage = memStorage()
  createPaneStore(storage).open(chat('s1'))
  const again = createPaneStore(storage)
  expect(activeTab(again)).toMatchObject({ kind: 'chat', sessionId: 's1', profile: 'nim', title: 'X' })
})

test('many chat tabs can be opened in the strip', () => {
  const s = createPaneStore(null)
  for (let i = 1; i <= 6; i++) s.open(chat(`s${i}`))
  expect(s.getState().tabs.map((t) => (t as { sessionId: string }).sessionId)).toEqual(['s1', 's2', 's3', 's4', 's5', 's6'])
})

test('retarget updates a chat tab\'s identity in place', () => {
  const store = createPaneStore(null)
  store.open({ kind: 'chat', title: 'New', sessionId: '', profile: 'default' })
  const id = store.getState().tabs[0].id
  store.retarget(id, 's9')
  expect(store.getState().tabs).toEqual([{ id, title: 'New', kind: 'chat', sessionId: 's9', profile: 'default' }])
  store.open({ kind: 'chat', title: 'x', sessionId: 's9', profile: 'default' })
  expect(store.getState().tabs).toHaveLength(1)
  store.open({ kind: 'chat', title: 'New', sessionId: '', profile: 'default' })
  expect(store.getState().tabs).toHaveLength(2)
})

test('retarget onto an already-open conversation keeps that tab and drops the duplicate', () => {
  const store = createPaneStore(null)
  store.open({ kind: 'chat', title: 'Existing', sessionId: 's9', profile: 'default' })
  store.open({ kind: 'chat', title: 'New', sessionId: '', profile: 'default' })
  const blank = store.getState().tabs[1].id
  store.retarget(blank, 's9')
  expect(store.getState().tabs).toHaveLength(1)
  expect(activeTab(store)).toMatchObject({ sessionId: 's9', title: 'Existing' })
})

test('inPlace replaces the active tab at its position; an identical open tab is only focused', () => {
  const s = createPaneStore(null)
  s.open(file('/a.md'))
  s.open(file('/b.md'))
  s.focus(s.getState().tabs[0].id)
  const oldId = s.getState().active
  s.open(file('/c.md'), { inPlace: true })
  expect(s.getState().tabs.map((t) => t.title)).toEqual(['c.md', 'b.md'])
  expect(activeTab(s)?.title).toBe('c.md')
  expect(s.getState().active).not.toBe(oldId)
  s.open(file('/b.md'), { inPlace: true })
  expect(s.getState().tabs.map((t) => t.title)).toEqual(['c.md', 'b.md'])
  expect(activeTab(s)?.title).toBe('b.md')
})

test('inPlace with no active tab appends', () => {
  const s = createPaneStore(null)
  s.open(file('/a.md'))
  s.deselect()
  s.open(file('/b.md'), { inPlace: true })
  expect(s.getState().tabs.map((t) => t.title)).toEqual(['a.md', 'b.md'])
})

describe('split view (columns with their own tabs)', () => {
  const ids = (s: ReturnType<typeof createPaneStore>) => s.getState().columns.map((c) => c.tabs.map((t) => t.title))

  test('newColumn opens right of the focused column, at most 3; then into the neighbour', () => {
    const s = createPaneStore(null)
    s.open(file('/a.md'))
    s.open(file('/b.md'), { newColumn: true })
    expect(ids(s)).toEqual([['a.md'], ['b.md']])
    s.focus(s.getState().columns[0].tabs[0].id)
    s.open(file('/c.md'), { newColumn: true })
    expect(ids(s)).toEqual([['a.md'], ['c.md'], ['b.md']])
    s.open(file('/d.md'), { newColumn: true })
    expect(ids(s)).toEqual([['a.md'], ['c.md'], ['b.md', 'd.md']])
    expect(activeTab(s)?.title).toBe('d.md')
  })

  test('a plain open goes into the focused column; inPlace replaces its shown tab', () => {
    const s = createPaneStore(null)
    s.open(file('/a.md'))
    s.open(file('/b.md'), { newColumn: true })
    s.open(file('/c.md'))
    expect(ids(s)).toEqual([['a.md'], ['b.md', 'c.md']])
    s.open(file('/d.md'), { inPlace: true })
    expect(ids(s)).toEqual([['a.md'], ['b.md', 'd.md']])
  })

  test('split moves a tab into a new column; closing the last tab of a column removes the column', () => {
    const s = createPaneStore(null)
    s.open(file('/a.md'))
    s.open(file('/b.md'))
    expect(s.split(activeTab(s)!.id)).toBe(true)
    expect(ids(s)).toEqual([['a.md'], ['b.md']])
    expect(s.split(activeTab(s)!.id)).toBe(false) // alone in its column
    s.close(activeTab(s)!.id)
    expect(ids(s)).toEqual([['a.md']])
    expect(activeTab(s)?.title).toBe('a.md')
  })

  test('moveTab drags a tab to another column; reopening an open tab focuses its column', () => {
    const s = createPaneStore(null)
    s.open(file('/a.md'))
    s.open(file('/b.md'))
    s.open(file('/c.md'), { newColumn: true })
    const [left, right] = s.getState().columns
    s.moveTab(left.tabs[1].id, right.id, 0)
    expect(ids(s)).toEqual([['a.md'], ['b.md', 'c.md']])
    s.open(file('/a.md'))
    expect(s.getState().activeColumn).toBe(left.id)
  })

  test('the section page hides the columns but keeps them; columns and widths survive a restart', () => {
    const storage = memStorage()
    const s = createPaneStore(storage)
    s.open(file('/a.md'))
    s.open(file('/b.md'), { newColumn: true })
    s.setWidths([500, 700])
    s.deselect()
    expect(s.getState().page).toBe(true)
    expect(s.getState().active).toBeNull()
    const again = createPaneStore(storage)
    expect(ids(again)).toEqual([['a.md'], ['b.md']])
    expect(again.getState().widths).toEqual([500, 700])
    expect(again.getState().page).toBe(false)
  })

  test('the old single-strip storage format becomes one column', () => {
    const storage = memStorage()
    storage.setItem('nisso.pane.v1', JSON.stringify({ tabs: [{ id: 't1', title: 'a.md', kind: 'file', path: '/a.md' }], active: 't1' }))
    const s = createPaneStore(storage)
    expect(ids(s)).toEqual([['a.md']])
    expect(s.getState().active).toBe('t1')
  })

  test('fit folds columns when the window is too narrow', () => {
    const s = createPaneStore(null)
    s.open(file('/a.md'))
    s.open(file('/b.md'), { newColumn: true })
    s.open(file('/c.md'), { newColumn: true })
    s.fit(700)
    expect(ids(s)).toEqual([['a.md', 'b.md'], ['c.md']])
  })
})

test('a session already open under an older id of its compression chain is focused and moved to the new id, not reopened', () => {
  const s = createPaneStore(null)
  s.open({ kind: 'chat', sessionId: 'old', profile: 'default', title: 'SEO' })
  s.open(file('/a.md'))
  s.open({ kind: 'chat', sessionId: 'tip', profile: 'default', title: 'SEO' }, { inPlace: true, sameAs: ['old', 'tip'] })
  const chats = s.getState().tabs.filter((t) => t.kind === 'chat')
  expect(chats).toHaveLength(1)
  expect(chats[0]).toMatchObject({ sessionId: 'tip' })
  expect(activeTab(s)?.id).toBe(chats[0].id)
  expect(s.getState().tabs.map((t) => t.title)).toEqual(['SEO', 'a.md'])
  // another profile's tab with the same id is a different conversation
  s.open({ kind: 'chat', sessionId: 'x', profile: 'nim', title: 'Nim' }, { sameAs: ['tip', 'x'] })
  expect(s.getState().tabs.filter((t) => t.kind === 'chat')).toHaveLength(2)
})

test('tabs of removed kinds (coding: tasks, project, work) are dropped on restore', () => {
  const storage = memStorage()
  createPaneStore(storage).open({ kind: 'file', path: '/a.md', title: 'a.md' })
  const raw = JSON.parse(storage.getItem('nisso.pane.v1') ?? 'null')
  raw.columns[0].tabs.push({ id: 'w1', kind: 'work', repo: '/r', worktree: '/r/wt', agent: 'claude', title: 'wt' }, { id: 't1', kind: 'tasks', title: 'x' })
  storage.setItem('nisso.pane.v1', JSON.stringify(raw))
  expect(createPaneStore(storage).getState().tabs.map((t) => t.kind)).toEqual(['file'])
})

test('an empty new conversation is another one in a project than without it, and the stored one is the same', () => {
  const s = createPaneStore(memStorage())
  const chat = (project?: string) => ({ kind: 'chat' as const, sessionId: '', profile: 'nim', title: 'New', ...(project ? { start: { project } } : {}) })
  s.open(chat())
  s.open(chat('p_1'))
  s.open(chat('p_1'))
  expect(s.getState().tabs).toHaveLength(2)
  s.retarget(s.getState().active!, 's1')
  s.open({ ...chat(), sessionId: 's1' })
  expect(s.getState().tabs).toHaveLength(2)
})

test('an empty new conversation goes to another bot in its place, with what was written; a stored one does not', () => {
  const s = createPaneStore(memStorage())
  s.open({ kind: 'chat', sessionId: '', profile: 'nim', title: 'New', start: { project: 'p_1' } })
  s.open({ kind: 'file', path: '/a.md', title: 'a.md' })
  const id = s.getState().tabs[0].id
  s.focus(id)
  s.giveTo(id, 'remote:0123456789abcdef:a', { draft: 'hi' })
  const [tab, file] = s.getState().tabs
  expect(tab).toMatchObject({ profile: 'remote:0123456789abcdef:a', draft: 'hi', sessionId: '', start: { project: 'p_1' } })
  expect(tab.id).not.toBe(id) // a fresh view
  expect(s.getState().active).toBe(tab.id)
  expect(file.title).toBe('a.md')
  s.retarget(tab.id, 's1')
  s.giveTo(tab.id, 'sage', {})
  expect(s.getState().tabs[0]).toMatchObject({ id: tab.id, sessionId: 's1', profile: 'remote:0123456789abcdef:a' })
})

test('a file tab follows its file to a new path, or gives way to a tab already open there', () => {
  const s = createPaneStore(null)
  s.open({ kind: 'file', path: '/d/a.md', title: 'a.md', edit: true })
  const id = s.getState().tabs[0]!.id
  s.repath(id, '/d/sub/b.md')
  expect(s.getState().tabs).toEqual([expect.objectContaining({ id, kind: 'file', path: '/d/sub/b.md', title: 'b.md', edit: true })])
  s.open({ kind: 'file', path: '/d/c.md', title: 'c.md', edit: true })
  const other = s.getState().tabs.find((t) => t.kind === 'file' && t.path === '/d/c.md')!.id
  s.repath(id, '/d/c.md')
  expect(s.getState().tabs.map((t) => t.id)).toEqual([other])
})
