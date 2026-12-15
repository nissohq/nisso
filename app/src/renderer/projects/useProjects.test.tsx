import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { InboxItem } from '../../shared/inbox'
import type { NissoApi } from '../../shared/ipc'
import type { ProjectsState } from '../../shared/projects'
import { ProjectMark } from './ProjectMark'
import { ProjectTag } from './ProjectTag'
import { ProjectFilter, useProjectChoice, type ProjectChoice } from './ProjectFilter'
import { project, projectsApi } from './testApi'
import { useProjects } from './useProjects'

const use = (api: object) => {
  window.nisso = api as NissoApi
}

test('every component shares one request and one subscription, and a change is read again', async () => {
  const { api, push } = projectsApi({ projects: [project('p_1', 'Webshop')] })
  use(api)
  const hook = renderHook(() => [useProjects(), useProjects(), useProjects()])
  expect(hook.result.current[0]).toMatchObject({ loaded: false, enabled: false })
  await waitFor(() => expect(hook.result.current[0].loaded).toBe(true))
  expect(hook.result.current[0]).toBe(hook.result.current[2])
  expect(api.projects).toHaveBeenCalledTimes(1)
  expect(api.onProjects).toHaveBeenCalledTimes(1)
  await push({ projects: [project('p_1', 'Shop')] })
  expect(hook.result.current[1].byId('p_1')?.name).toBe('Shop')
  expect(hook.result.current[1].byId('p_2')).toBeNull()
  expect(api.projects).toHaveBeenCalledTimes(2)
})

test('a change while the answer is on its way is not lost', async () => {
  const { api } = projectsApi()
  const answers: ((s: ProjectsState) => void)[] = []
  const read = vi.fn(() => new Promise<ProjectsState>((r) => answers.push(r)))
  let changed = () => {}
  use({ ...api, projects: read, onProjects: (cb: () => void) => ((changed = cb), () => {}) })
  const hook = renderHook(() => useProjects())
  act(() => changed())
  act(() => changed())
  expect(read).toHaveBeenCalledTimes(1)
  const state = { enabled: true, proposals: [], sessions: {}, foldersImported: true, projectContext: true }
  await act(async () => answers[0]({ ...state, projects: [] }))
  expect(read).toHaveBeenCalledTimes(2)
  await act(async () => answers[1]({ ...state, projects: [project('p_1', 'A')] }))
  expect(hook.result.current.projects).toHaveLength(1)
  expect(read).toHaveBeenCalledTimes(2)
})

test('the project of a conversation is found under any of its ids, per bot', async () => {
  use(projectsApi({ projects: [project('p_1', 'A')], sessions: { 'neo/s1': 'p_1', 'default/d1': 'p_1' } }).api)
  const { result } = renderHook(() => useProjects())
  await waitFor(() => expect(result.current.loaded).toBe(true))
  const { ofSession } = result.current
  expect([ofSession('neo', 's1'), ofSession('mira', 's1'), ofSession('neo', 's2', ['s0', 's1']), ofSession('', 'd1'), ofSession(null, 'toString')]).toEqual(['p_1', null, 'p_1', 'p_1', null])
})

test('a new item that waits for the owner brings new numbers, the same inbox again does not', async () => {
  const { api } = projectsApi()
  let inbox: (i: InboxItem[]) => void = () => {}
  use({ ...api, onInbox: (cb: typeof inbox) => ((inbox = cb), () => {}) })
  renderHook(() => useProjects())
  await waitFor(() => expect(api.projects).toHaveBeenCalledTimes(1))
  const item = { key: 'a', kind: 'approval', status: 'open' } as unknown as InboxItem
  await act(async () => inbox([item]))
  await act(async () => inbox([item]))
  expect(api.projects).toHaveBeenCalledTimes(2)
})

test('a failed read keeps the list and is tried again; an older app without projects has none', async () => {
  vi.useFakeTimers()
  try {
    const { api } = projectsApi({ projects: [project('p_1', 'A')] })
    api.projects.mockRejectedValueOnce(new Error('down'))
    use(api)
    const { result } = renderHook(() => useProjects())
    await act(async () => {})
    expect(result.current.loaded).toBe(false)
    await act(async () => void (await vi.advanceTimersByTimeAsync(2_000)))
    expect(result.current.projects).toHaveLength(1)
    use({})
    const older = renderHook(() => useProjects())
    await act(async () => {})
    expect(older.result.current).toMatchObject({ loaded: false, enabled: false, projects: [] })
  } finally {
    vi.useRealTimers()
  }
})

test('the tag names the project, also an archived one, or says there is none; with the feature off it is not there', async () => {
  const { api, push } = projectsApi({ projects: [project('p_1', 'Old one', { archived: true })] })
  use(api)
  const view = render(<><ProjectTag id="p_1" /><ProjectTag id={null} /></>)
  expect(await screen.findByText('Old one')).toBeInTheDocument()
  expect(screen.getByText('No project')).toBeInTheDocument()
  await push({ enabled: false, projects: [] })
  expect(view.container).toBeEmptyDOMElement()
})

test('the mark shows the first character whole', () => {
  const family = '\u{1F468}‍\u{1F469}‍\u{1F467}'
  const { container } = render(<>{['webshop', `${family} home`].map((name) => <ProjectMark key={name} project={{ name, color: '#126fd4' }} />)}</>)
  expect([...container.children].map((c) => c.textContent)).toEqual(['W', family])
})

test('where a row belongs: what was not read is not "in none"', async () => {
  const links = { sessions: { 'neo/s1': 'p_1', 'neo/out': null }, tasks: { 'shop/t2': null, 'main/t1': 'p_1' }, jobs: { 'neo/j1': 'p_1' }, apps: { form: 'p_1' } }
  const { api, push } = projectsApi({ projects: [project('p_1', 'A', { board: 'shop' })], ...links })
  use(api)
  const { result } = renderHook(() => useProjects())
  await waitFor(() => expect(result.current.loaded).toBe(true))
  const s = (id: string, x = {}) => result.current.sessionIn({ id, profile: 'neo', ...x })
  const branch = { origin: { id: 's1', branch: true } }
  expect([s('s1'), s('s9'), s('s9', { lineage: ['s1'] }), s('b', branch), s('out', branch), s('s9', { origin: 'unknown' })]).toEqual(['p_1', null, 'p_1', 'p_1', null, undefined])
  expect([s('s1', { origin: 'unknown' }), s('s9', { origin: null })]).toEqual(['p_1', null])
  const { taskIn, jobIn, appIn } = result.current
  expect([taskIn('shop', 't1'), taskIn('shop', 't2'), taskIn('main', 't1'), taskIn('main', 't9'), jobIn('neo', 'j1'), jobIn('neo', 'j2'), appIn('form'), appIn('x')]).toEqual(['p_1', null, 'p_1', null, 'p_1', null, 'p_1', null])
  await push({ failed: ['sessions'] })
  expect([s('s1'), s('s9'), s('s9', { origin: 'unknown' }), s('s9', { lineage: ['s8'] }), s('b', { origin: { id: 's7', branch: true } })]).toEqual(['p_1', null, undefined, undefined, undefined])
  // An older app does not say it.
  await push({ jobs: undefined, apps: undefined })
  expect([result.current.jobIn('neo', 'j2'), result.current.appIn('form')]).toEqual([undefined, undefined])
})

test('a filter goes back to everything when its project is archived or gone, and no project is offered that is archived', async () => {
  const { api, push } = projectsApi({ projects: [project('p_1', 'A'), project('p_2', 'Old', { archived: true })] })
  use(api)
  const hook = renderHook(({ c }: { c: ProjectChoice }) => useProjectChoice(c), { initialProps: { c: { id: 'p_1' } as ProjectChoice } })
  const offered = () => screen.getAllByRole('menuitemradio').map((x) => x.querySelector('.pj-menu-name')!.textContent)
  const seen = () => ['p_1', 'p_2', null, undefined, 'p_gone'].map((x) => hook.result.current(x))
  await waitFor(() => expect(seen()).toEqual([true, false, false, false, false]))
  hook.rerender({ c: null })
  expect(seen()).toEqual([false, false, true, false, true])
  hook.rerender({ c: { id: 'p_1' } })
  render(<ProjectFilter value={{ id: 'p_1' }} onChange={() => {}} />)
  await userEvent.click(screen.getByRole('button', { name: 'Project: A' }))
  expect(offered()).toEqual(['All projects', 'A', 'No project'])
  await push({ projects: [project('p_1', 'A', { archived: true })] })
  expect(seen()).toEqual([true, true, true, true, true])
  expect(offered()).toEqual(['All projects', 'No project'])
  expect(document.querySelector('.pj-filter')).toHaveAccessibleName('Project: All projects')
})
