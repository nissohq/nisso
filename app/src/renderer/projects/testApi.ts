import { act, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NissoApi } from '../../shared/ipc'
import type { ItemRef, LeftItem, ProjectDecision, ProjectInput, ProjectPatch, ProjectProposal, ProjectsState, ProjectView } from '../../shared/projects'

// Test-only helper: the projects of a `window.nisso` mock, which change as those of the app do.

export const project = (id: string, name: string, extra: Partial<ProjectView> = {}): ProjectView => ({
  id, slug: id, name, color: '#126fd4', description: '', folder: id, board: null, createdBy: null, createdAt: 1, updatedAt: 1, archived: false,
  counts: { sessions: 0, docs: 0, tasks: 0, jobs: 0, apps: 0 }, waiting: 0, lastActivity: null, ...extra
})

export const proposal = (id: string, name: string, extra: Partial<ProjectProposal> = {}): ProjectProposal => ({
  id, profile: 'default', session: null, name, color: '#8a5a00', description: '', items: [], docs: [], status: 'waiting', at: 1, ...extra
})

export function projectsApi(init: Partial<ProjectsState> = {}) {
  let state: ProjectsState = { enabled: true, projects: [], proposals: [], sessions: {}, foldersImported: true, projectContext: true, ...init }
  const listeners = new Set<() => void>()
  const set = (patch: Partial<ProjectsState>): void => {
    state = { ...state, ...patch }
    for (const l of listeners) l()
  }
  const api = {
    projects: vi.fn(async () => state),
    onProjects: vi.fn((cb: () => void) => {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    }),
    projectItems: vi.fn(async () => ({ sessions: [], docs: [], tasks: [], jobs: [], apps: [], failed: [] }) as Awaited<ReturnType<NissoApi['projectItems']>>),
    projectCreate: vi.fn(async (input: ProjectInput) => {
      const p = project(`p_${state.projects.length + 1}`, input.name, input as Partial<ProjectView>)
      set({ projects: [...state.projects, p] })
      return p
    }),
    projectUpdate: vi.fn(async (id: string, patch: ProjectPatch) => {
      const p = { ...state.projects.find((x) => x.id === id)!, ...patch }
      set({ projects: state.projects.map((x) => (x.id === id ? p : x)) })
      return p
    }),
    projectRemove: vi.fn(async (id: string) => set({ projects: state.projects.filter((p) => p.id !== id) })),
    projectLink: vi.fn(async (ref: ItemRef, id: string | null) => {
      const kind = `${ref.kind}s` as 'jobs'
      if (ref.kind !== 'session') return set({ [kind]: { ...state[kind], [ref.key]: id } })
      const { [ref.key]: _old, ...sessions } = state.sessions
      set({ sessions: id ? { ...sessions, [ref.key]: id } : sessions })
    }),
    projectsSetEnabled: vi.fn(async (on: boolean) => set({ enabled: on })),
    projectLeaveOut: vi.fn(async (item: Pick<LeftItem, 'kind' | 'key'>) => set({ left: state.left?.filter((l) => l.kind !== item.kind || l.key !== item.key) })),
    projectDecide: vi.fn(async (id: string, d: ProjectDecision): Promise<ProjectProposal> => {
      const p = state.proposals.find((x) => x.id === id)!
      const next: ProjectProposal = d.create ? { ...p, status: 'created', projectId: `of_${id}` } : { ...p, status: 'rejected' }
      const proposals = state.proposals.map((x) => (x.id === id ? next : x))
      const made = project(`of_${id}`, p.name, { color: p.color, description: p.description, ...((d.create && d.input) as Partial<ProjectView>) })
      set(d.create ? { proposals, projects: [...state.projects, made] } : { proposals })
      return next
    }),
    projectsImportFolders: vi.fn(async () => set({ foldersImported: true })),
    boards: vi.fn(async () => [{ slug: 'main', name: 'Main', total: 2 }, { slug: 'shop', name: 'Shop', total: 1 }]),
    fsPlaces: vi.fn(async () => [{ label: 'Nisso', path: '/Users/u/Documents/Nisso' }])
  }
  return { api, push: (patch: Partial<ProjectsState>) => act(async () => set(patch)), state: () => state }
}

let time = performance.now()
/** The time goes by in which what has just appeared takes no press. From then on it stands still until the next call. */
export function settle(): void {
  time += 10_000
  vi.spyOn(performance, 'now').mockReturnValue(time)
}

/** Opens the project filter that says `from`, and picks `to`. */
export async function pickProject(from: string, to: string): Promise<void> {
  await userEvent.click(await screen.findByRole('button', { name: `Project: ${from}` }))
  await userEvent.click(await screen.findByRole('menuitemradio', { name: to }))
}

/** What a drag carries, as jsdom has none. */
export function dataTransfer() {
  const data = new Map<string, string>()
  return { setData: (k: string, v: string) => void data.set(k, v), getData: (k: string) => data.get(k) ?? '', get types() { return [...data.keys()] }, effectAllowed: '', dropEffect: '' }
}
