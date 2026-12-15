import { act, render } from '@testing-library/react'
import type { SessionListItem } from '../../../shared/chat'
import type { CronJob } from '../../../shared/cron'
import type { DocEntry } from '../../../shared/docs'
import type { NissoApi } from '../../../shared/ipc'
import type { ProjectItems, ProjectsState, TaskRow } from '../../../shared/projects'
import { project, projectsApi } from '../../projects/testApi'
import { MobileApp, type Bridge } from '../MobileApp'
import { mobileScreens } from '../screens'

// Test-only helper: the phone app over a mocked bridge, with one project that has something of everything.

const now = Math.floor(Date.now() / 1000)
export const DIR = '/Users/u/Documents/Nisso/shop'
const row = (id: string, title: string, profile: string, ago: number): SessionListItem => ({ id, title, preview: `About ${title}`, lastActive: now - ago, source: 'desktop', profile })
const doc = (name: string, extra: Partial<DocEntry> = {}): DocEntry => ({ name, path: `${DIR}/${name}`, isDir: false, size: 1, mtime: Date.now(), author: 'neo', ...extra }) as DocEntry
export const ITEMS = {
  sessions: [row('s3', 'Old talk', 'neo', 9000), row('s1', 'Gift box page', 'neo', 60), row('s2', 'Weekly sales', 'default', 30)],
  docs: [doc('Pictures', { isDir: true }), doc('prices.md', { title: 'Prices' })],
  tasks: [{ id: 't1', title: 'Check the page', status: 'review', assignee: 'neo', priority: null, comment_count: 0, created_at: now, started_at: now, board: 'shop' } as unknown as TaskRow],
  jobs: [{ id: 'j1', name: 'Find broken links', profile: 'neo', profile_name: 'Neo', enabled: true, schedule: { kind: 'cron', expr: '0 3 * * *' }, prompt: 'x' } as unknown as CronJob],
  apps: [{ slug: 'calc', title: 'Price calculator', profile: 'neo', createdAt: now, updatedAt: now, currentVersion: 1, versions: [], url: null, thumbnail: null, installed: false }],
  failed: []
} satisfies ProjectItems
export const SHOP = project('p_1', 'Webshop', { folder: 'shop', board: 'shop', description: 'The coffee shop.', counts: { sessions: 3, docs: 2, tasks: 4, jobs: 1, apps: 5 } })
export const OFFICE = project('p_2', 'Office', { createdBy: 'neo' })
export const OLD = project('p_3', 'Old one', { archived: true })

/** Opens the phone at `hash`. `api`: what replaces a part of the mocked one. */
export async function phone(hash: string, state: Partial<ProjectsState> = {}, api: Record<string, unknown> = {}) {
  window.history.replaceState(null, '', hash)
  const p = projectsApi({ projects: [SHOP, OFFICE, OLD], ...state })
  p.api.projectItems.mockImplementation((async () => ITEMS) as never)
  let setLink: (s: 'up' | 'down') => void = () => {}
  const nisso = {
    ...p.api,
    getConn: vi.fn(async () => ({ server: 'up', auth: 'signed-in' })),
    onConn: vi.fn(() => () => {}),
    inbox: vi.fn(async () => []),
    onInbox: vi.fn(() => () => {}),
    bots: vi.fn(async () => [{ name: 'default', displayName: 'Nisso' }, { name: 'neo', displayName: 'Neo' }]),
    botAvatar: vi.fn(async () => null),
    getAppPrefs: vi.fn(async () => ({ hiddenBots: [] })),
    cronJobs: vi.fn(async () => ITEMS.jobs),
    cronRuns: vi.fn(async () => []),
    projectTaskCreate: vi.fn(async () => ({ board: 'shop', id: 't_9' })),
    docsList: vi.fn(async () => ({ entries: [{ ...doc('box.png'), path: `${DIR}/Pictures/box.png` }] })),
    ...api
  }
  window.nisso = nisso as unknown as NissoApi
  const bridge = {
    api: window.nisso,
    paired: () => true,
    setVisible() {},
    onLink: (cb: (s: 'up' | 'down') => void) => {
      setLink = cb
      cb('up')
      return () => {}
    }
  } as unknown as Bridge
  const view = render(<MobileApp bridge={bridge} screens={mobileScreens} />)
  await act(async () => {})
  return { ...p, nisso: nisso as typeof nisso & Record<string, ReturnType<typeof vi.fn>>, view, link: (s: 'up' | 'down') => act(async () => setLink(s)) }
}

// Read by the parts that the computer's screens share with the phone's.
const flags = window as unknown as { __NISSO_MOBILE__?: boolean }
beforeEach(() => void (flags.__NISSO_MOBILE__ = true))
afterEach(() => void delete flags.__NISSO_MOBILE__)

export const at = (hash: string) => vi.waitFor(() => expect(window.location.hash).toBe(hash))
