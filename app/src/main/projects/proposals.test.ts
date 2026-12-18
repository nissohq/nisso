// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { opendir } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { actionsForItem, badgeCount, itemTitle, type InboxItem } from '../../shared/inbox'
import { DOC_FILES_MAX, PROJECT_COLORS } from '../../shared/projects'
import { createDocsService, type DocsService } from '../docs/service'
import { EngineHttpError } from '../engine-api/http'
import { createFsService } from '../files/fs-service'
import { InboxActions } from '../inbox/actions'
import { InboxStore } from '../inbox/store'
import { StateFile } from '../state-file'
import { ProjectProposals, type ProposalInput } from './proposals'
import { ProjectsService, type ProjectsDeps } from './service'
import { DECIDED_KEPT, ProjectStore } from './store'

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, opendir: vi.fn(fs.opendir) }
})

let tmp: string
let root: string
let docs: DocsService
beforeEach(() => {
  tmp = mkdtempSync(join(os.tmpdir(), 'proposals-'))
  root = join(tmp, 'docs')
  mkdirSync(root)
  docs = createDocsService({ home: tmp, dataDir: join(tmp, 'data'), places: async () => [{ label: 'All', path: tmp }], trash: async () => undefined })
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => {
  docs.stop()
  vi.useRealTimers()
  vi.restoreAllMocks()
  rmSync(tmp, { recursive: true, force: true })
})

/** Built on the files of the folder, so a second call is the app started again. */
function start(o: { move?: ProjectsDeps['docs']['move'] | null } = {}) {
  const file = new StateFile(join(tmp, 'data', 'nisso-projects.json'))
  const store = new ProjectStore(file)
  const inbox = new InboxStore(new StateFile(join(tmp, 'data', 'state.json')))
  const list = (dir: string) => createFsService(tmp).listDir(dir, false)
  const projects = new ProjectsService({
    store,
    http: { get: async () => Promise.reject(new EngineHttpError(404, '')) },
    inbox,
    home: { boards: async () => [] },
    cron: { cronJobs: async () => [] },
    chat: { sessionsPage: async () => ({ sessions: [], state: 'ready' }), sessionById: async () => null },
    apps: () => null,
    docs: { root: () => root, list, names: list, home: tmp, ...(o.move === null ? {} : { move: o.move ?? docs.move }) }
  } as unknown as ProjectsDeps)
  const proposals = new ProjectProposals({ store, projects, inbox })
  const actions = new InboxActions({} as never, inbox)
  actions.onProjectReject = (id) => proposals.reject(id)
  return { store, inbox, projects, proposals, actions, saved: () => file.read<{ projects: unknown[]; proposals: { status: string }[] }>(null as never) }
}
const input = (o: Partial<ProposalInput> = {}): ProposalInput => ({ profile: 'neo', session: 's1', name: 'Webshop', description: 'Sells bread.', items: [], docs: [], ...o })

const fakeClock = (): void => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
/** Lets the fake clock run until it is done. The disk is a real one, and the clock stands while it is at work, however busy the machine is. */
async function done<T>(p: Promise<T>): Promise<T> {
  let open = true
  const end = (): void => void (open = false)
  p.then(end, end)
  while (open) {
    await new Promise((r) => setImmediate(r))
    if (!process.getActiveResourcesInfo().some((r) => r.startsWith('FSReq'))) vi.advanceTimersByTime(20)
  }
  return p
}

describe('a proposal', () => {
  it('makes no project: a waiting proposal and one to-do that needs the owner', async () => {
    const { store, inbox, projects, proposals } = start()
    const told = vi.fn()
    proposals.on('items', told)
    const p = proposals.propose(input())
    expect(store.list()).toEqual([])
    expect((await projects.state()).proposals).toEqual([p])
    expect(p).toMatchObject({ status: 'waiting', color: PROJECT_COLORS[0] })
    const [item, ...more] = inbox.items()
    expect(more).toEqual([])
    expect(item).toMatchObject({ key: `project:${p.id}`, kind: 'project', who: 'neo', summary: 'Sells bread.', sessionId: 's1', proposal: p.id })
    expect(itemTitle(item)).toBe('New project: Webshop')
    expect(badgeCount(inbox.items())).toBe(1)
    expect(told.mock.calls).toEqual([[[item]]])
  })

  it('takes the next colour that no project and no waiting proposal has', async () => {
    const { projects, proposals } = start()
    await projects.create({ name: 'A', color: PROJECT_COLORS[0] })
    await projects.create({ name: 'B', color: PROJECT_COLORS[2] })
    expect([1, 2].map((n) => proposals.propose(input({ name: `N${n}` })).color)).toEqual([PROJECT_COLORS[1], PROJECT_COLORS[3]])
  })

  it('of the same bot and name takes the place of the waiting one', () => {
    const { store, inbox, proposals } = start()
    const a = proposals.propose(input())
    const other = proposals.propose(input({ profile: 'trin' }))
    const b = proposals.propose(input({ name: 'webshop' }))
    expect(Object.fromEntries(store.proposals().map((p) => [p.id, p.status]))).toEqual({ [a.id]: 'replaced', [other.id]: 'waiting', [b.id]: 'waiting' })
    expect(inbox.items().map((i) => i.key).sort()).toEqual([`project:${other.id}`, `project:${b.id}`].sort())
  })
})

describe('the owner decides', () => {
  it('two presses at once make one project, and both get it', async () => {
    const { store, proposals } = start()
    const { id } = proposals.propose(input())
    const [a, b] = await Promise.all([proposals.decide(id, { create: true }), proposals.decide(id, { create: true, input: {} })])
    expect(store.list()).toHaveLength(1)
    expect([a.projectId, b.projectId]).toEqual([store.list()[0].id, store.list()[0].id])
    await expect(proposals.decide(id, { create: true })).rejects.toThrow('projects.decided')
    expect(store.list()).toHaveLength(1)
  })

  it('edits that come while another approval runs are refused, not lost without a word', async () => {
    const { store, proposals } = start()
    const { id } = proposals.propose(input())
    const first = proposals.decide(id, { create: true })
    await expect(proposals.decide(id, { create: true, input: { name: 'Bakery' } })).rejects.toThrow('projects.decided')
    await first
    expect(store.list().map((p) => p.name)).toEqual(['Webshop'])
  })

  it('also when the folder has to be checked first; a rejection meanwhile is refused', async () => {
    const { store, proposals } = start()
    const { id } = proposals.propose(input())
    const both = [proposals.decide(id, { create: true, input: { folder: 'shop' } }), proposals.decide(id, { create: true })]
    await expect(proposals.decide(id, { create: false })).rejects.toThrow('projects.decided')
    await expect(proposals.reject(id)).rejects.toThrow('projects.decided')
    const [a, b] = await Promise.all(both)
    expect(a.projectId).toBe(b.projectId)
    expect(store.list().map((p) => p.folder)).toEqual(['shop'])
  })

  it('creates with what they changed, moves the items and the documents in, and closes the to-do', async () => {
    mkdirSync(join(root, 'notes'))
    writeFileSync(join(root, 'plan.md'), '# Plan')
    writeFileSync(join(root, 'notes', 'a.md'), '# A')
    const { store, inbox, proposals } = start()
    const { id } = proposals.propose(input({ items: [{ kind: 'session', key: 'neo/s1' }, { kind: 'task', key: 'main/t_1' }], docs: ['plan.md', 'notes/a.md'] }))
    const done = await proposals.decide(id, { create: true, input: { name: 'Bakery', color: PROJECT_COLORS[4], description: 'New.' } })
    const [p] = store.list()
    expect(p).toMatchObject({ name: 'Bakery', color: PROJECT_COLORS[4], description: 'New.', createdBy: 'neo', folder: 'bakery' })
    expect(store.links(p.id)).toEqual([{ kind: 'session', key: 'neo/s1' }, { kind: 'task', key: 'main/t_1' }])
    expect(readFileSync(join(root, 'bakery', 'plan.md'), 'utf8')).toBe('# Plan')
    expect(existsSync(join(root, 'bakery', 'a.md'))).toBe(true)
    expect(existsSync(join(root, 'plan.md'))).toBe(false)
    expect(done).toMatchObject({ status: 'created', projectId: p.id })
    expect(done.left).toBeUndefined()
    expect(store.proposals()).toEqual([done])
    expect(inbox.items()[0].closed?.reason).toBe('answered')
    expect(badgeCount(inbox.items())).toBe(0)
  })

  it('what cannot be moved is named, and the project is there', async () => {
    const { store, projects, proposals } = start()
    await projects.create({ name: 'Other' })
    mkdirSync(join(root, 'other'))
    mkdirSync(join(root, '.hidden'))
    mkdirSync(join(root, 'webshop'))
    for (const f of ['good.md', 'twice.md', 'webshop/twice.md', 'webshop/in.md', '.hidden/h.md']) writeFileSync(join(root, f), '#')
    writeFileSync(join(tmp, 'outside.md'), '#')
    symlinkSync(join(tmp, 'outside.md'), join(root, 'link.md'))
    const bad = ['gone.md', join(tmp, 'outside.md'), '../outside.md', 'link.md', '.hidden/h.md', 'other', 'twice.md']
    const { id } = proposals.propose(input({ items: [{ kind: 'session', key: 'share-0123456789abcdef/s1' }], docs: [...bad, 'webshop/in.md', 'good.md'] }))
    const done = await proposals.decide(id, { create: true, seen: { other: { kind: 'folder', files: 0 } } })
    expect(done.left).toEqual(['session:share-0123456789abcdef/s1', ...bad])
    expect(store.get(done.projectId!)?.name).toBe('Webshop')
    expect(['good.md', 'in.md'].map((f) => existsSync(join(root, 'webshop', f)))).toEqual([true, true])
    expect(['other', '.hidden/h.md', 'twice.md'].map((f) => existsSync(join(root, f)))).toEqual([true, true, true])
    expect(existsSync(join(tmp, 'outside.md'))).toBe(true)
  })

  it('what the owner leaves out while the rest is still being moved does not come back', async () => {
    for (const f of ['a.md', 'b.md', 'c.md']) writeFileSync(join(root, f), '#')
    const m = start({
      move: async ([from]) => {
        if (from.endsWith('b.md')) await m.projects.leaveOut({ kind: 'doc', key: 'a.md' })
        throw new Error('no')
      }
    })
    const { id } = m.proposals.propose(input({ docs: ['a.md', 'b.md', 'c.md'] }))
    await m.proposals.decide(id, { create: true })
    expect(m.store.proposals()[0].left).toEqual(['b.md', 'c.md'])
  })

  it('a link in the documents folder is no way around what is protected', async () => {
    const { store, projects, proposals } = start()
    for (const d of ['team/other', 'team/free', '.priv', 'links', 'webshop']) mkdirSync(join(root, d), { recursive: true })
    for (const f of ['team/other/plan.md', 'team/free/f.md', '.priv/s.md', 'webshop/in.md']) writeFileSync(join(root, f), '#')
    for (const [to, link] of [['team', 'l1'], ['.priv', 'l2'], ['webshop', 'l3'], ['team', 'links/l4']]) symlinkSync(join(root, to), join(root, link))
    await projects.create({ name: 'Other', folder: 'team/other' })
    await projects.create({ name: 'Linked', folder: 'links/l4/linked' })
    const bad = ['l1/other', 'l1/other/plan.md', 'l2/s.md', 'team', 'links']
    const { id } = proposals.propose(input({ docs: [...bad, 'l3/in.md', 'l1/free/f.md'] }))
    const folder = { kind: 'folder' as const, files: 9 }
    const done = await proposals.decide(id, { create: true, seen: { team: folder, links: folder, 'l1/other': folder } })
    expect(done.left).toEqual(bad)
    expect(store.get(done.projectId!)?.folder).toBe('webshop')
    for (const f of ['team/other/plan.md', '.priv/s.md', 'webshop/in.md', 'webshop/f.md', 'links/l4']) expect(existsSync(join(root, f)), f).toBe(true)
    expect(existsSync(join(root, 'team/free/f.md'))).toBe(false)
  })

  it('takes no document and no task of another project, only the conversation it was proposed in', async () => {
    const { store, projects, proposals } = start()
    const other = await projects.create({ name: 'Other', board: 'shop' })
    const old = await projects.create({ name: 'Old' })
    mkdirSync(join(root, 'other'))
    mkdirSync(join(root, 'old'))
    for (const f of ['other/plan.md', 'old/o.md']) writeFileSync(join(root, f), '#')
    const task = (key: string) => ({ kind: 'task' as const, key })
    store.linkAll([
      { ref: { kind: 'session', key: 'neo/s1' }, projectId: other.id },
      { ref: task('main/t_linked'), projectId: other.id },
      { ref: task('main/t_old'), projectId: old.id },
      { ref: task('shop/t_out'), projectId: null }
    ])
    await projects.update(old.id, { archived: true })
    const keys = ['main/t_linked', 'main/t_old', 'shop/t_board', 'shop/t_out', 'main/t_free']
    const { id } = proposals.propose(input({ items: [{ kind: 'session', key: 'neo/s1' }, ...keys.map(task)], docs: ['other/plan.md', 'old/o.md'] }))
    const done = await proposals.decide(id, { create: true })
    expect(done.left).toEqual(['task:main/t_linked', 'task:main/t_old', 'task:shop/t_board', 'other/plan.md', 'old/o.md'])
    expect(store.links(done.projectId!)).toEqual([{ kind: 'session', key: 'neo/s1' }, task('shop/t_out'), task('main/t_free')])
    expect(store.projectOf(task('main/t_linked'))).toBe(other.id)
    expect(existsSync(join(root, 'other', 'plan.md'))).toBe(true)
  })

  it('without a documents service the documents are left, and no folder is made', async () => {
    writeFileSync(join(root, 'plan.md'), '#')
    const { proposals } = start({ move: null })
    const { id } = proposals.propose(input({ docs: ['plan.md'] }))
    expect((await proposals.decide(id, { create: true })).left).toEqual(['plan.md'])
    expect(existsSync(join(root, 'webshop'))).toBe(false)
  })

  it('a project that cannot be created leaves the proposal waiting', async () => {
    const { store, inbox, proposals } = start()
    const { id } = proposals.propose(input())
    await expect(proposals.decide(id, { create: true, input: { name: '' } })).rejects.toThrow('projects.nameInvalid')
    await expect(proposals.decide(id, { create: true, input: { folder: '../x' } })).rejects.toThrow('projects.folderInvalid')
    expect([store.list().length, store.proposals()[0].status, badgeCount(inbox.items())]).toEqual([0, 'waiting', 1])
    expect((await proposals.decide(id, { create: true })).status).toBe('created')
  })

  it('a rejection creates nothing and is final', async () => {
    const { store, inbox, proposals } = start()
    const { id } = proposals.propose(input())
    expect((await proposals.decide(id, { create: false })).status).toBe('rejected')
    expect(inbox.items()[0].closed).toBeTruthy()
    for (const create of [true, false]) await expect(proposals.decide(id, { create } as never)).rejects.toThrow('projects.decided')
    await expect(proposals.decide('pp_x', { create: true })).rejects.toThrow('projects.proposalNotFound')
    expect(store.list()).toEqual([])
  })
})

describe('what stands at the paths of the documents', () => {
  const fill = (dir: string, names: string[]): void => {
    mkdirSync(join(root, dir), { recursive: true })
    for (const n of names) writeFileSync(join(root, dir, n), '#')
  }
  const nowOf = async (m: ReturnType<typeof start>) => (await m.projects.state()).proposals[0].docsNow

  it('is in the state: a file, a folder with the number of its files on every level, or nothing', async () => {
    fill('offers', ['a.md', 'b.md', '.hidden'])
    fill('offers/old', ['c.md'])
    fill('offers/.git', ['d', 'e'])
    fill('.priv', ['s.md'])
    writeFileSync(join(root, 'plan.md'), '#')
    writeFileSync(join(tmp, 'outside.md'), '#')
    const m = start()
    m.proposals.propose(input({ docs: ['plan.md', 'offers', 'none.md', join(tmp, 'outside.md'), '../outside.md', '.priv/s.md'] }))
    const gone = { kind: 'gone' }
    expect(await nowOf(m)).toEqual({ 'plan.md': { kind: 'file' }, offers: { kind: 'folder', files: 3, hidden: true }, 'none.md': gone, [join(tmp, 'outside.md')]: gone, '../outside.md': gone, '.priv/s.md': gone })
    // It is never stored.
    expect(m.store.proposals()[0]).not.toHaveProperty('docsNow')
  })

  it('a hidden file is told of, but not what the Finder leaves behind; one that appeared since refuses the move', async () => {
    fill('offers', ['a.md', '.DS_Store'])
    fill('keys', ['.env'])
    const m = start()
    const { id } = m.proposals.propose(input({ docs: ['offers', 'keys'] }))
    const seen = await nowOf(m)
    expect(seen).toEqual({ offers: { kind: 'folder', files: 1 }, keys: { kind: 'folder', files: 0, hidden: true } })
    fill('offers/deep', ['.env'])
    await expect(m.proposals.decide(id, { create: true, seen })).rejects.toThrow('projects.contentsChanged')
    expect((await m.proposals.decide(id, { create: true, seen: await nowOf(m) })).status).toBe('created')
  })

  it('a folder that does not answer holds up nothing, is read only once at a time, and is not approved unseen', async () => {
    fill('slow', ['a.md'])
    fill('offers', ['a.md'])
    const real = vi.mocked(opendir).getMockImplementation()!
    let answer = (): void => undefined
    const stuck = new Promise<void>((r) => (answer = r))
    let asked = 0
    vi.mocked(opendir).mockImplementation(async (path, o) => {
      if (String(path).endsWith('slow')) {
        asked++
        await stuck
      }
      return real(path, o)
    })
    fakeClock()
    const m = start()
    const { id } = m.proposals.propose(input({ docs: ['slow', 'offers'] }))
    const at = performance.now()
    const unread = { kind: 'folder', unread: true }
    expect(await done(nowOf(m))).toEqual({ slow: unread, offers: { kind: 'folder', files: 1 } })
    expect(performance.now() - at).toBeLessThan(3000)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000)
    const again = performance.now()
    expect((await done(nowOf(m)))!.slow).toEqual(unread)
    expect(performance.now() - again).toBeLessThan(900)
    expect(asked).toBe(1)
    // Whatever number the card showed before, it is not known now.
    const offers = { kind: 'folder' as const, files: 1 }
    await expect(done(m.proposals.decide(id, { create: true, seen: { offers, slow: { kind: 'folder', files: 400 } } }))).rejects.toThrow('projects.contentsChanged')
    expect(asked).toBe(1)
    const told = new Promise<void>((r) => m.projects.once('changed', () => r()))
    answer()
    await told
    clock.mockRestore()
    vi.mocked(opendir).mockImplementation(real)
    // It can be decided after that line was seen.
    expect((await done(m.proposals.decide(id, { create: true, seen: { offers, slow: { kind: 'folder', unread: true } } }))).left).toBeUndefined()
  })

  it('what cannot be read is not said to be empty', async () => {
    fill('offers/locked', ['a.md'])
    const real = vi.mocked(opendir).getMockImplementation()!
    vi.mocked(opendir).mockImplementation(async (path, o) => {
      if (String(path).endsWith('locked')) throw Object.assign(new Error('no'), { code: 'EACCES' })
      return real(path, o)
    })
    const m = start()
    m.proposals.propose(input({ docs: ['offers'] }))
    expect(await nowOf(m)).toEqual({ offers: { kind: 'folder', unread: true } })
    vi.mocked(opendir).mockImplementation(real)
  })

  it('a folder in it that is gone by the time it is read leaves the number unknown, not the whole gone', async () => {
    fill('offers/old', ['a.md'])
    const real = vi.mocked(opendir).getMockImplementation()!
    vi.mocked(opendir).mockImplementation(async (path, o) => {
      if (String(path).endsWith('old')) throw Object.assign(new Error('no'), { code: 'ENOENT' })
      return real(path, o)
    })
    const m = start()
    m.proposals.propose(input({ docs: ['offers'] }))
    const now = await nowOf(m)
    vi.mocked(opendir).mockImplementation(real)
    expect(now).toEqual({ offers: { kind: 'folder', unread: true } })
  })

  it('one too large to look through counts as one with hidden files', async () => {
    fill('huge', [])
    const real = vi.mocked(opendir).getMockImplementation()!
    vi.mocked(opendir).mockImplementation(async () => (async function* () {
      for (let i = 0; i < 6_000; i++) yield { name: `${i}.md`, isDirectory: () => false }
    })() as never)
    const m = start()
    m.proposals.propose(input({ docs: ['huge'] }))
    const now = await nowOf(m)
    vi.mocked(opendir).mockImplementation(real)
    expect(now).toEqual({ huge: { kind: 'folder', files: DOC_FILES_MAX, more: true, hidden: true } })
  })

  it('a large folder is counted up to a limit', async () => {
    fill('big', Array.from({ length: DOC_FILES_MAX + 1 }, (_, i) => `${i}.md`))
    const m = start()
    m.proposals.propose(input({ docs: ['big'] }))
    expect(await nowOf(m)).toEqual({ big: { kind: 'folder', files: DOC_FILES_MAX, more: true } })
  })

  it('is read again after a short while, not at every question', async () => {
    fill('offers', ['a.md'])
    const m = start()
    m.proposals.propose(input({ docs: ['offers'] }))
    const at = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at)
    expect(await nowOf(m)).toEqual({ offers: { kind: 'folder', files: 1 } })
    fill('offers', ['b.md'])
    expect(await nowOf(m)).toEqual({ offers: { kind: 'folder', files: 1 } })
    clock.mockReturnValue(at + 60_000)
    expect(await nowOf(m)).toEqual({ offers: { kind: 'folder', files: 2 } })
  })

  it('an approval moves a folder with no more in it than the card showed', async () => {
    fill('offers', ['a.md'])
    const m = start()
    const { id } = m.proposals.propose(input({ docs: ['offers'] }))
    const seen = await nowOf(m)
    fill('offers', ['b.md'])
    // Not said to be a folder, or with fewer files.
    for (const s of [undefined, seen]) await expect(m.proposals.decide(id, { create: true, seen: s })).rejects.toThrow('projects.contentsChanged')
    expect([m.store.list().length, m.store.proposals()[0].status]).toEqual([0, 'waiting'])
    // What is shown now is the new one, at once.
    const fresh = await nowOf(m)
    expect(fresh).toEqual({ offers: { kind: 'folder', files: 2 } })
    expect((await m.proposals.decide(id, { create: true, seen: fresh })).left).toBeUndefined()
    expect(existsSync(join(root, 'webshop', 'offers', 'b.md'))).toBe(true)
  })

  it('a document that became a folder, or came back, is not moved unseen', async () => {
    const m = start()
    const { id } = m.proposals.propose(input({ docs: ['a.md'] }))
    await expect(m.proposals.decide(id, { create: true, seen: { 'a.md': { kind: 'file' } } })).resolves.toMatchObject({ left: ['a.md'] })
    const next = m.proposals.propose(input({ name: 'Next', docs: ['b.md'] }))
    fill('b.md', ['x.md'])
    await expect(m.proposals.decide(next.id, { create: true, seen: { 'b.md': { kind: 'file' } } })).rejects.toThrow('projects.contentsChanged')
    await expect(m.proposals.decide(next.id, { create: true, seen: { 'b.md': { kind: 'gone' } } })).rejects.toThrow('projects.contentsChanged')
  })

  it('what changes while the rest is being moved is left out', async () => {
    for (const f of ['a.md', 'b.md']) writeFileSync(join(root, f), '#')
    const m = start({
      move: async (paths, dir) => {
        rmSync(join(root, 'b.md'))
        fill('b.md', ['x.md'])
        return docs.move(paths, dir)
      }
    })
    const { id } = m.proposals.propose(input({ docs: ['a.md', 'b.md'] }))
    expect((await m.proposals.decide(id, { create: true })).left).toEqual(['b.md'])
    expect(existsSync(join(root, 'b.md', 'x.md'))).toBe(true)
  })
})

describe('an approval with folders that are slow to read', () => {
  const real = vi.mocked(opendir).getMockImplementation()!
  beforeEach(fakeClock)
  afterEach(() => {
    vi.useRealTimers()
    vi.mocked(opendir).mockImplementation(real)
  })
  /** Every folder of which the name starts with "slow" takes this long to open. */
  const slow = (ms: number): void => {
    vi.mocked(opendir).mockImplementation(async (path, o) => {
      if (String(path).split('/').pop()!.startsWith('slow')) await new Promise((r) => setTimeout(r, ms))
      return real(path, o)
    })
  }
  const pass = (ms: number) => done(new Promise((r) => setTimeout(r, ms)))
  const make = (dirs: string[], docs = dirs) => {
    for (const d of dirs) {
      mkdirSync(join(root, d), { recursive: true })
      writeFileSync(join(root, d, 'a.md'), '#')
    }
    const m = start()
    const { id } = m.proposals.propose(input({ docs }))
    const shown = async () => (await done(m.projects.state())).proposals[0].docsNow
    return { ...m, id, shown, press: async () => done(m.proposals.decide(id, { create: true, seen: await shown() })) }
  }

  it('one that always takes longer than the limit goes through with the second press', async () => {
    slow(3_500)
    const { shown, press } = make(['slow'])
    await shown()
    await pass(4_000)
    expect(await shown()).toEqual({ slow: { kind: 'folder', files: 1 } })
    await expect(press()).rejects.toThrow('projects.contentsChanged')
    // It stays so, however late the number comes.
    await pass(20_000)
    expect(await shown()).toEqual({ slow: { kind: 'folder', unread: true } })
    const p = await press()
    expect([p.status, p.left]).toEqual(['created', undefined])
  })

  it('eight of them, and one with many slow folders in it, are waited for', async () => {
    slow(1_200)
    const eight = make(Array.from({ length: 8 }, (_, i) => `slow${i}`))
    await eight.shown()
    await pass(9_000)
    expect(Object.values((await eight.shown())!)).toEqual(Array.from({ length: 8 }, () => ({ kind: 'folder', files: 1 })))
    expect((await eight.press()).left).toBeUndefined()
  })

  it('one that goes on being read is waited for past the limit', async () => {
    slow(2_000)
    const deep = make(['deep/slow1', 'deep/slow2', 'deep/slow3', 'deep/slow4'], ['deep'])
    await deep.shown()
    await pass(9_000)
    expect(await deep.shown()).toEqual({ deep: { kind: 'folder', files: 4 } })
    expect((await deep.press()).left).toBeUndefined()
  })

  it('before its move, one that has not changed is waited for without the others', async () => {
    // The second one's reading shows that it goes on only while the first is read beside it.
    const m = make(['deep/slow1', 'slowest'], ['deep', 'slowest'])
    vi.mocked(opendir).mockImplementation(async (path, o) => {
      const name = String(path).split('/').pop()!
      await new Promise((r) => setTimeout(r, name === 'slowest' ? 5_000 : name === 'slow1' ? 2_500 : name === 'deep' ? 2_000 : 0))
      return real(path, o)
    })
    await m.shown()
    await pass(9_000)
    expect(await m.shown()).toEqual({ deep: { kind: 'folder', files: 1 }, slowest: { kind: 'folder', files: 1 } })
    const p = await m.press()
    expect([p.status, p.left]).toEqual(['created', undefined])
  })
})

describe('the to-do of a proposal', () => {
  it('no inbox action creates a project; its rejection is the one of the proposal', async () => {
    const { store, inbox, proposals, actions } = start()
    const { id } = proposals.propose(input())
    const item = (): InboxItem => inbox.items()[0]
    expect(actionsForItem(item())).toEqual(['reject', 'snooze'])
    await expect(actions.approve(item())).rejects.toThrow()
    await expect(actions.requestChanges(item(), 'x')).rejects.toThrow()
    await expect(actions.unblock(item(), 'x')).rejects.toThrow()
    await expect(actions.answerBlocked(item(), 'x')).rejects.toThrow()
    await expect(actions.closeWithoutAnswer(item())).rejects.toThrow()
    expect(() => actions.markRead(item())).toThrow()
    expect([store.list().length, store.proposals()[0].status, item().closed]).toEqual([0, 'waiting', undefined])
    actions.snooze(item(), 'activity')
    expect(badgeCount(inbox.items())).toBe(0)
    await actions.reject(item(), '')
    expect(store.proposals()).toMatchObject([{ id, status: 'rejected' }])
    expect(item().closed).toBeTruthy()
    expect(store.list()).toEqual([])
  })

  it('is hidden while the projects are off, when nothing can be decided, and comes back', async () => {
    const { store, inbox, projects, proposals } = start()
    const told = vi.fn()
    const { id } = proposals.propose(input())
    proposals.on('items', told)
    await projects.setEnabled(false)
    expect(inbox.items()).toEqual([])
    expect((await projects.state()).proposals).toEqual([])
    await expect(proposals.decide(id, { create: true })).rejects.toThrow('projects.off')
    await expect(proposals.decide(id, { create: false })).rejects.toThrow('projects.off')
    expect(() => proposals.propose(input({ name: 'B' }))).toThrow('projects.off')
    await projects.setEnabled(true)
    expect(inbox.items().map((i) => i.key)).toEqual([`project:${id}`])
    expect(told).not.toHaveBeenCalled()
    expect([store.list().length, store.proposals()[0].status]).toEqual([0, 'waiting'])
  })

  it('follows a renamed bot, and goes with a deleted one', async () => {
    const { store, inbox, projects, proposals } = start()
    proposals.propose(input({ items: [{ kind: 'session', key: 'neo/s1' }] }))
    projects.renameProfile('neo', 'leo')
    expect(store.proposals()[0]).toMatchObject({ profile: 'leo', items: [{ kind: 'session', key: 'leo/s1' }] })
    expect(inbox.items().map((i) => i.who)).toEqual(['leo'])
    projects.dropProfile('leo')
    expect([store.proposals(), inbox.items()]).toEqual([[], []])
  })
})

describe('after a restart', () => {
  it('a waiting proposal still waits, with the same to-do', () => {
    const { id } = start().proposals.propose(input())
    const { store, inbox } = start()
    expect(store.proposals()).toMatchObject([{ id, status: 'waiting' }])
    expect(inbox.items().map((i) => i.key)).toEqual([`project:${id}`])
  })

  it.each([[1, ['a.md', 'b.md', 'c.md']], [2, ['b.md', 'c.md']]])('a crash while document %i was being moved leaves one project, which cannot be made again', async (at, left) => {
    for (const f of ['a.md', 'b.md', 'c.md']) writeFileSync(join(root, f), '#')
    let reached = (): void => undefined
    const stuck = new Promise<void>((r) => (reached = r))
    const move = vi.fn(async (paths: string[], dir: string) => {
      if (move.mock.calls.length < at) return docs.move(paths, dir)
      reached()
      return new Promise<string[]>(() => undefined)
    })
    const first = start({ move })
    const { id } = first.proposals.propose(input({ docs: ['a.md', 'b.md', 'c.md'] }))
    void first.proposals.decide(id, { create: true })
    await stuck
    // While it runs, nothing is called left out.
    expect(first.store.proposals()[0]).toMatchObject({ status: 'created' })
    expect(first.store.proposals()[0].left).toBeUndefined()

    const { store, inbox, proposals } = start()
    expect(store.list()).toHaveLength(1)
    expect(store.proposals()).toMatchObject([{ id, status: 'created', projectId: store.list()[0].id, left }])
    expect(badgeCount(inbox.items())).toBe(0)
    await expect(proposals.decide(id, { create: true })).rejects.toThrow('projects.decided')
    expect(store.list()).toHaveLength(1)
  })

  it('the project and the decision are one write', async () => {
    const { store, proposals, saved } = start()
    const { id } = proposals.propose(input())
    const seen: [number, string][] = []
    store.on('changed', () => seen.push([saved().projects.length, saved().proposals[0].status]))
    await proposals.decide(id, { create: true })
    expect(seen).toEqual([[1, 'created']])
  })

  it('a to-do whose proposal was decided or is lost does not come back', async () => {
    const a = start()
    const { id } = a.proposals.propose(input())
    const open = readFileSync(join(tmp, 'data', 'state.json'))
    await a.proposals.decide(id, { create: true })
    writeFileSync(join(tmp, 'data', 'state.json'), open)
    expect(badgeCount(start().inbox.items())).toBe(0)
    writeFileSync(join(tmp, 'data', 'state.json'), open)
    rmSync(join(tmp, 'data', 'nisso-projects.json'))
    expect(start().inbox.items()).toEqual([])
  })
})

describe('the stored proposals', () => {
  it('hold all that would move, and the titles of the tasks, also after a restart', async () => {
    const p = start().proposals.propose(input({ items: [{ kind: 'session', key: 'neo/s1' }, { kind: 'task', key: 'main/t_1' }, { kind: 'task', key: 'main/t_2' }], docs: ['a.md', 'b/c.md'], titles: { 'main/t_1': 'Bake' } }))
    expect((await start().projects.state()).proposals).toEqual([{ ...p, docsNow: { 'a.md': { kind: 'gone' }, 'b/c.md': { kind: 'gone' } } }])
    expect(p.titles).toEqual({ 'main/t_1': 'Bake' })
  })

  it('keep every waiting one and the last decided ones', async () => {
    const { store, proposals } = start()
    const first = proposals.propose(input({ name: 'first' }))
    const second = proposals.propose(input({ name: 'second' }))
    for (let n = 0; n < DECIDED_KEPT + 5; n++) await proposals.decide(proposals.propose(input({ name: `n${n}` })).id, { create: false })
    expect(store.proposals()).toHaveLength(DECIDED_KEPT + 2)
    await proposals.decide(first.id, { create: false })
    const kept = store.proposals()
    expect(kept.filter((p) => p.status === 'rejected')).toHaveLength(DECIDED_KEPT)
    // The one decided last is kept, however old it is.
    expect(kept.find((p) => p.id === first.id)?.status).toBe('rejected')
    expect(kept.find((p) => p.id === second.id)?.status).toBe('waiting')
  })

  it('a broken entry is left out, and a forged state is none', () => {
    mkdirSync(join(tmp, 'data'), { recursive: true })
    const good = { id: 'pp_1', profile: 'neo', name: 'A', status: 'waiting' }
    writeFileSync(join(tmp, 'data', 'nisso-projects.json'), JSON.stringify({ v: 1, proposals: [null, 5, { ...good, id: 'x', status: 'yes' }, { ...good, name: '' }, good, good] }))
    expect(start().store.proposals()).toEqual([{ ...good, session: null, color: PROJECT_COLORS[0], description: '', items: [], docs: [], at: 0 }])
  })
})
