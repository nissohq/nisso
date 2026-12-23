// @vitest-environment node
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EngineHttpError } from '../../main/engine-api/http'
import { kanbanSwitch, onBotsAnswerChanged, ownerSetting, Prefs, questionsSwitch, type PrefsData } from '../../main/prefs'
import { ProjectStore } from '../../main/projects/store'
import { freezeStateFiles, StateFile } from '../../main/state-file'
import type { InboxItem } from '../../shared/inbox'
import type { Project } from '../../shared/projects'
import { HubUnreachable } from './client'
import { conflictViews, engineConfigSync } from './config-wiring'
import { cronSync, type CronApi } from './cron-sync'
import { openDocStore, wireDoc, type DocStore } from './doc-store'
import { isVirtualRel, sha256 } from './docs'
import { setBotWatcher } from './guard'
import { projectSync, settleClashes } from './project-sync'

const MAC = 'mac-1'
const VPS = 'vps-1'
const kindOf = (id: string) => (id === MAC ? 'mac' : id === VPS ? 'vps' : null) as 'mac' | 'vps' | null
const dirs: string[] = []
const stores: DocStore[] = []
afterEach(() => {
  setBotWatcher(null)
  for (const s of stores.splice(0)) s.close()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'projects-sync-'))
  dirs.push(d)
  return d
}

type Job = Record<string, unknown> & { id: string }

/**
 * Two machines with their real stores, job lists and config sync, and the hub's doc store in process. `older`: the one
 * whose Nisso does not know the switch of the questions.
 */
function rig(older?: string, names = false) {
  const hub = openDocStore(tmp())
  stores.push(hub)
  const key = randomBytes(32)
  let clock = 1_000_000
  const tick = () => (clock += 1000)
  const machine = (self: string, prefix: string) => {
    const home = tmp()
    fs.mkdirSync(join(home, 'profiles', 'neo'), { recursive: true })
    const botHome = (p: string) => (p === 'default' ? home : join(home, 'profiles', p))
    const jobs = {
      read: (p: string): Job[] => {
        try {
          return (JSON.parse(fs.readFileSync(join(botHome(p), 'cron', 'jobs.json'), 'utf8')) as { jobs: Job[] }).jobs
        } catch {
          return []
        }
      },
      write: (p: string, list: Job[]) => {
        fs.mkdirSync(join(botHome(p), 'cron'), { recursive: true })
        fs.writeFileSync(join(botHome(p), 'cron', 'jobs.json'), JSON.stringify({ jobs: list }))
      }
    }
    let n = 0
    const missing = new Set<string>()
    const set = (p: string, id: string, u: object) => jobs.write(p, jobs.read(p).map((j) => (j.id === id ? { ...j, ...u } : j)))
    const api: CronApi = {
      async create(p, body) {
        if (missing.has(String(body.workdir))) throw new EngineHttpError(400, 'no such folder')
        const id = `${prefix}${++n}`
        const { paused, ...rest } = body
        jobs.write(p, [...jobs.read(p), { id, ...rest, enabled: !paused }])
        return id
      },
      update: async (p, id, u) => set(p, id, u),
      pause: async (p, id) => set(p, id, { enabled: false }),
      resume: async (p, id) => set(p, id, { enabled: true }),
      remove: async (p, id) => jobs.write(p, jobs.read(p).filter((j) => j.id !== id)),
      trigger: async () => undefined
    }
    const syncDir = tmp()
    const cron = cronSync({ syncDir, self, selfName: self === MAC ? 'mac' : 'vps', home: () => home, api, selected: () => ({ self: self === MAC, epoch: 1 }), now: () => clock, log: () => undefined })
    const log: string[] = []
    const file = new StateFile(join(tmp(), 'nisso-projects.json'))
    let ids = 0
    const openStore = () => new ProjectStore(file, { now: tick, newId: () => `p_${prefix}${++ids}` })
    let store = openStore()
    const prefsFile = new StateFile(join(tmp(), 'prefs.json'))
    let prefs = new Prefs(prefsFile)
    const openProjects = () => projectSync({ store, cron, log: (m) => log.push(m), ...(self === older ? {} : { questions: questionsSwitch(prefs), kanban: kanbanSwitch(prefs), ...(names ? { owner: ownerSetting(prefs, self === MAC ? { set: (p) => (prefs.set(p as Partial<PrefsData>), null as never) } : undefined) } : {}) }) })
    let projects = openProjects()
    const items: InboxItem[] = []
    const net = { down: false, duringPush: null as (() => void) | null, duringPull: null as (() => void) | null }
    const call = async <T>(f: () => T): Promise<T> => {
      if (net.down) throw new HubUnreachable('down')
      return f()
    }
    const openSync = () => engineConfigSync({
      ...{ syncDir, self, isVps: self === VPS, key, kindOf, owners: () => [], cron, projects, bots: null, between: (pass) => pass(), log: () => undefined },
      hub: {
        push: (at, f, ops) => call(() => {
          const r = hub.push(self, at, f, ops)
          net.duringPush?.()
          return r
        }),
        changes: (since) => call(() => {
          const r = hub.changes(since)
          if (r.changes.length) net.duringPull?.()
          return r
        }),
        doc: (path) => call(() => wireDoc(hub.doc(path))),
        mcpPlaces: () => call(() => hub.mcpPlaces()),
        now: tick
      },
      engine: {
        home: () => home,
        cli: async (args) => {
          if (args[1] === 'rename') fs.renameSync(botHome(args[2]), botHome(args[3]))
          return { code: 0 }
        }
      },
      profiles: () => ['default', ...fs.readdirSync(join(home, 'profiles')).sort()],
      inbox: { items: () => items, upsertExternal: (i: InboxItem) => items.push(i) > 0, resolve: () => undefined }
    })
    let sync = openSync()
    /** Nisso is closed and opened again; `meanwhile` may touch the file of the projects. */
    const restart = (meanwhile?: () => void) => {
      meanwhile?.()
      store = openStore()
      prefs = new Prefs(prefsFile)
      projects = openProjects()
      sync = openSync()
    }
    const pass = async () => {
      setBotWatcher({ renamed: (from, to) => store.renameProfile(from, to), deleted: (bot) => store.dropProfile(bot) })
      return sync.pass()
    }
    const all = () => [...store.list(), ...store.list({ archived: true })]
    return { self, home, get store() { return store }, file, prefsFile, get prefs() { return prefs }, get projects() { return projects }, cron, jobs, missing, log, items, net, pass, restart, get sync() { return sync }, all, jobLinks: (id: string) => store.links(id).filter((r) => r.kind === 'job').map((r) => r.key) }
  }
  const a = machine(MAC, 'j')
  const b = machine(VPS, 'k')
  /** Enough passes for a change of either side to go there and back. */
  const settle = async () => {
    for (let i = 0; i < 3; i++) for (const m of [a, b]) await m.pass()
    expect([(await a.pass()).pushed, (await b.pass()).pushed]).toEqual([0, 0])
    expect(b.all()).toEqual(a.all())
  }
  const conflicts = () => conflictViews(hub.conflictsSince(0), tmp(), kindOf, (id) => a.store.get(id)?.name ?? null, clock)
  return { hub, a, b, settle, conflicts, tick }
}

const job = (id: string, over: Record<string, unknown> = {}): Job => ({ id, name: id, prompt: 'x', schedule: 'every 60m', enabled: true, ...over })
const jobRef = (key: string) => ({ kind: 'job', key }) as const
const putDoc = (hub: DocStore, rel: string, text: string) => hub.push(VPS, 1, [{ path: `bot/default/${rel}`, baseRev: 0, sha256: sha256(text), content: Buffer.from(text).toString('base64') }])

describe('projects on two machines', () => {
  it('a new, edited, archived project and the switch arrive in one pass, as they are, and nothing is sent back', async () => {
    const { a, b } = rig()
    const over = async () => {
      await a.pass()
      await b.pass()
      expect(b.all()).toEqual(a.all())
      expect((await b.pass()).pushed).toBe(0)
      expect((await a.pass()).pushed).toBe(0)
    }
    const p = a.store.create({ name: 'Webshop', description: 'd', board: 'shop' }, 'neo')
    await over()
    expect(b.store.get(p.id)).toEqual(p)
    a.store.update(p.id, { name: 'Shop' })
    await over()
    a.store.update(p.id, { archived: true })
    await over()
    expect(b.store.list({ archived: true }).map((x) => x.name)).toEqual(['Shop'])
    a.store.setEnabled(false)
    await over()
    expect(b.store.enabled()).toBe(false)
    // Switched off, the projects still travel, and none counts as deleted.
    a.store.update(p.id, { name: 'Shop 2' })
    await over()
    b.store.setEnabled(true)
    await b.pass()
    await a.pass()
    expect(a.store.enabled()).toBe(true)
  })

  it('a machine where the switch was never used does not overrule the other one', async () => {
    const { a, b, settle, conflicts } = rig()
    a.store.setEnabled(false)
    await a.pass()
    b.store.create({ name: 'B' }, null)
    await settle()
    expect([a.store.enabled(), b.store.enabled()]).toEqual([false, false])
    expect(conflicts()).toEqual([])
  })

  it('edits of different projects both live; of the same one the later save wins, and one conflict has its name', async () => {
    const { a, b, settle, conflicts } = rig()
    const p = a.store.create({ name: 'One' }, null)
    const q = a.store.create({ name: 'Two' }, null)
    await settle()
    a.net.down = b.net.down = true
    a.store.update(p.id, { name: 'One A' })
    b.store.update(q.id, { name: 'Two B' })
    await a.pass()
    await b.pass()
    a.net.down = b.net.down = false
    await settle()
    expect(a.all().map((x) => x.name)).toEqual(['One A', 'Two B'])
    expect(conflicts()).toEqual([])

    a.net.down = b.net.down = true
    a.store.update(p.id, { name: 'Early' })
    await a.pass()
    b.store.update(p.id, { name: 'Late' })
    await b.pass()
    a.net.down = b.net.down = false
    // The later save comes to the hub first.
    await b.pass()
    await settle()
    expect(a.store.get(p.id)?.name).toBe('Late')
    expect(conflicts()).toMatchObject([{ file: 'Late', about: 'project', kept: 'vps', lost: 'mac', restorable: true }])
    for (const m of [a, b]) expect(m.items.map((i) => [i.titleKey, i.titleParams])).toEqual([['homebase.projectConflict.title', { project: expect.any(String), machine: 'VPS' }]])
  })

  it.each(['the edit', 'the deletion'])('deleted on one machine, edited on the other, %s last: both end up the same, and no link is left over', async (last) => {
    const { a, b, settle, conflicts } = rig()
    const p = a.store.create({ name: 'One' }, null)
    await settle()
    const mine = { kind: 'session', key: 'neo/s1' } as const
    b.store.link(mine, p.id)
    a.net.down = b.net.down = true
    const steps = [async () => (a.store.remove(p.id), a.pass()), async () => (b.store.update(p.id, { name: 'Edited' }), b.pass())]
    for (const step of last === 'the edit' ? steps : steps.reverse()) await step()
    a.net.down = b.net.down = false
    await settle()
    const lives = last === 'the edit'
    expect(b.all().map((x) => x.name)).toEqual(lives ? ['Edited'] : [])
    expect(b.store.linkState(mine)).toBe(lives ? p.id : undefined)
    expect(conflicts()).toMatchObject([{ file: lives ? 'Edited' : '', about: 'project' }])
  })

  it('what the owner changes while a pass runs is not overwritten by it', async () => {
    const { a, b, settle } = rig()
    const p = a.store.create({ name: 'One' }, null)
    a.net.duringPush = () => {
      a.net.duringPush = null
      a.store.update(p.id, { name: 'Typed meanwhile' })
    }
    await a.pass()
    expect(a.store.get(p.id)?.name).toBe('Typed meanwhile')
    await settle()
    expect(b.store.get(p.id)?.name).toBe('Typed meanwhile')
  })

  it.each([['the Mac', 0], ['the VPS', 1]] as const)('the switch set back on %s while an edit of the other machine comes in: both agree', async (_, i) => {
    const { a, b, settle } = rig()
    const [here, there] = [[a, b], [b, a]][i]
    here.store.setEnabled(true)
    await settle()
    there.store.setEnabled(false)
    await there.pass()
    // Off, and on again, between the scan and the answer: the text is what was agreed on before.
    const flips = [false, true]
    here.net.duringPull = () => {
      here.net.duringPull = null
      here.store.setEnabled(flips.shift()!)
      const put = here.projects.writeVirtual
      vi.spyOn(here.projects, 'writeVirtual').mockImplementationOnce(async (...x) => {
        const r = await put(...x)
        here.store.setEnabled(flips.shift()!)
        return r
      })
    }
    await here.pass()
    expect(here.store.enabled()).toBe(true)
    await settle()
    expect(there.store.enabled()).toBe(here.store.enabled())
  })

  it('during a move nothing is taken half: the project arrives after it', async () => {
    const { a, b } = rig()
    const p = a.store.create({ name: 'One' }, null)
    await a.pass()
    const thaw = freezeStateFiles([b.file.path])
    await expect(b.pass()).rejects.toThrow('projects.moving')
    thaw()
    await b.pass()
    expect(b.store.get(p.id)).toEqual(p)
  })
})

describe('a project list that is gone or broken', () => {
  /** Both machines in agreement, with links on both; then the file of `a` is lost. */
  async function lost(how: (file: string) => void) {
    const r = rig()
    const { a, b } = r
    a.jobs.write('neo', [job('j1')])
    const p = a.store.create({ name: 'One' }, null)
    const q = a.store.create({ name: 'Two' }, null)
    a.store.link(jobRef('neo/j1'), p.id)
    a.store.setEnabled(false)
    await r.settle()
    const mine = { kind: 'session', key: 'neo/s1' } as const
    b.store.link(mine, p.id)
    const before = b.all()
    const links = b.store.links(p.id)
    a.restart(() => how(a.file.path))
    expect(a.all()).toEqual([])
    const healthy = () => {
      expect(b.all()).toEqual(before)
      expect(b.store.links(p.id)).toEqual(links)
      expect(b.store.enabled()).toBe(false)
    }
    return { ...r, p, q, before, healthy }
  }

  it.each([['missing', (f: string) => fs.rmSync(f)], ['broken', (f: string) => fs.writeFileSync(f, '{"projects": [')]])('%s: the projects, their jobs and the switch come back from the hub, and the other machine keeps its own', async (_, how) => {
    const { a, b, p, before, healthy, settle, conflicts } = await lost(how)
    // The rest goes on meanwhile.
    a.jobs.write('default', [job('j9')])
    await a.pass()
    expect(a.all()).toEqual(before)
    expect([a.store.enabled(), a.jobLinks(p.id)]).toEqual([false, ['neo/j1']])
    await b.pass()
    expect(b.jobs.read('default')).toHaveLength(1)
    healthy()
    a.restart()
    await settle()
    healthy()
    expect(conflicts()).toEqual([])
  })

  it('broken, with an edit on the other machine and a restart: nothing is deleted anywhere', async () => {
    const { a, b, p, q, settle } = await lost((f) => fs.writeFileSync(f, '{"projects": ['))
    b.store.update(q.id, { name: 'Two B' })
    await b.pass()
    // Nisso is closed right after the edit has rewritten the file with this one project.
    await a.projects.writeVirtual(`projects/${q.id}.json`, b.projects.virtualDocs('default')!.find((d) => d.rel.includes(q.id))!.content)
    a.restart()
    expect(a.all().map((x) => x.name)).toEqual(['Two B'])
    await settle()
    a.restart()
    await settle()
    expect(a.all().map((x) => x.name)).toEqual(['One', 'Two B'])
    expect(b.store.linkState({ kind: 'session', key: 'neo/s1' })).toBe(p.id)
  })

  it('missing while the hub is away: nothing is queued as deleted', async () => {
    const { a, before, healthy, settle } = await lost((f) => fs.rmSync(f))
    a.net.down = true
    await a.pass()
    a.net.down = false
    await settle()
    healthy()
    expect(a.all()).toEqual(before)
  })

  it('a project that was really deleted stays deleted, also after a restart before the next pass', async () => {
    const { a, b, settle } = rig()
    const p = a.store.create({ name: 'One' }, null)
    await settle()
    a.store.remove(p.id)
    a.restart()
    await settle()
    expect(b.all()).toEqual([])
  })

  it('one that the other machine has deleted meanwhile does not come back', async () => {
    const { a, b, p, q, settle } = await lost((f) => fs.rmSync(f))
    b.store.remove(p.id)
    await b.pass()
    await settle()
    expect(a.all().map((x) => x.id)).toEqual([q.id])
  })
})

describe('the switch of the kanban', () => {
  it('reaches the other machine once the owner has used it, apart from the other switch', async () => {
    const { a, b, hub, settle, conflicts } = rig()
    const DOC = 'bot/default/projects/kanban.json'
    await settle()
    expect(hub.doc(DOC)).toBeNull()
    a.prefs.set({ kanban: false })
    b.prefs.set({ botsAnswerQuestions: true })
    await settle()
    expect(hub.doc(DOC)?.content.toString()).toBe('{"enabled":false}')
    for (const m of [a, b]) expect(m.prefs.get()).toMatchObject({ kanban: false, botsAnswerQuestions: true })
    b.prefs.set({ kanban: true })
    await settle()
    expect(a.prefs.get().kanban).toBe(true)
    expect(conflicts()).toEqual([])
  })
})

describe("the owner's name and language", () => {
  const DOC = 'bot/default/projects/owner.json'
  it('a VPS that nobody has told them takes the Mac\'s; a later change goes both ways', async () => {
    const { a, b, hub, settle, conflicts } = rig(undefined, true)
    a.prefs.set({ ownerName: 'Anna', language: 'hu' })
    await settle()
    expect(hub.doc(DOC)?.content.toString()).toBe('{"name":"Anna","language":"hu"}')
    expect(b.prefs.get()).toMatchObject({ ownerName: 'Anna', language: 'hu' })
    b.prefs.set({ ownerName: 'Anna B.', language: 'en' })
    await settle()
    expect(a.prefs.get()).toMatchObject({ ownerName: 'Anna B.', language: 'en' })
    expect(conflicts()).toEqual([])
  })

  it('what is no name or language changes nothing', () => {
    const { a } = rig(undefined, true)
    a.prefs.set({ ownerName: 'Anna', language: 'hu' })
    const s = ownerSetting(a.prefs)
    for (const v of [{ name: '', language: 'hu' }, { name: 'B', language: 'xx' }, { name: 1, language: 'hu' }]) expect(s.set(v)).toBe(false)
    expect(a.prefs.get()).toMatchObject({ ownerName: 'Anna', language: 'hu' })
  })
})

describe('the switch of the questions', () => {
  const DOC = 'bot/default/projects/questions.json'
  const on = (m: { prefs: Prefs }) => m.prefs.get().botsAnswerQuestions
  const owner = (m: { prefs: Prefs }, v: boolean) => m.prefs.set({ botsAnswerQuestions: v })

  it('has no document until the owner uses it; then the other machine follows, both ways, and sends nothing back', async () => {
    const { a, b, hub, settle, conflicts } = rig()
    const heard = vi.fn()
    const off = onBotsAnswerChanged(heard)
    await settle()
    expect(hub.doc(DOC)).toBeNull()
    owner(a, true)
    await a.pass()
    expect(hub.doc(DOC)?.content.toString()).toBe('{"enabled":true}')
    await b.pass()
    expect(new Prefs(b.prefsFile).get().botsAnswerQuestions).toBe(true)
    expect(heard).toHaveBeenCalledTimes(1)
    expect([(await b.pass()).pushed, (await a.pass()).pushed]).toEqual([0, 0])
    owner(b, false)
    await settle()
    expect([on(a), on(b)]).toEqual([false, false])
    expect(heard).toHaveBeenCalledTimes(2)
    expect(conflicts()).toEqual([])
    off()
  })

  it('what the owner chose here since the scan stays, and the hub decides', async () => {
    const { a, b, settle, conflicts } = rig()
    owner(a, true)
    await settle()
    owner(b, false)
    await b.pass()
    const answers: unknown[] = []
    // Switched off and on again while the change of the other machine comes in.
    a.net.duringPull = () => {
      a.net.duringPull = null
      owner(a, false)
      const put = a.projects.writeVirtual
      vi.spyOn(a.projects, 'writeVirtual').mockImplementationOnce(async (...x) => {
        const r = await put(...x)
        answers.push(r)
        owner(a, true)
        return r
      })
    }
    await a.pass()
    expect([answers, on(a)]).toEqual([['changed'], true])
    await settle()
    expect([on(a), on(b)]).toEqual([true, true])
    expect(conflicts()).toMatchObject([{ about: 'questionsSwitch', file: '', kept: 'mac', lost: 'vps' }])
  })

  it('lost with the settings, it comes back from the hub', async () => {
    const { a, b, settle } = rig()
    owner(a, true)
    await settle()
    a.restart(() => fs.rmSync(a.prefsFile.path))
    expect(on(a)).toBeUndefined()
    await settle()
    expect([on(a), on(b)]).toEqual([true, true])
  })

  it('during a move it is not taken half: it arrives after it', async () => {
    const { a, b } = rig()
    owner(a, true)
    await a.pass()
    const thaw = freezeStateFiles([b.prefsFile.path])
    await expect(b.pass()).rejects.toThrow('move')
    expect(on(b)).toBeUndefined()
    thaw()
    await b.pass()
    expect(new Prefs(b.prefsFile).get().botsAnswerQuestions).toBe(true)
  })

  it('a project with its name is never taken for it, on either side', async () => {
    const { a, hub } = rig()
    const good = a.store.create({ name: 'One' }, null)
    a.store.put({ ...good, id: 'questions', slug: 'q', folder: 'q' })
    expect(a.projects.virtualDocs('default').map((d) => d.rel)).toEqual([`projects/${good.id}.json`])
    a.store.remove('questions')
    putDoc(hub, 'projects/questions.json', JSON.stringify({ ...good, id: 'questions', jobs: [] }))
    await a.pass()
    expect(a.all()).toEqual([good])
    expect(on(a)).toBeUndefined()
    expect(a.log).toEqual(['projects/questions.json skipped: not a valid document'])
  })

  it('an older Nisso skips it once: it neither sends nor deletes anything, and the rest goes on', async () => {
    const { a, b, hub } = rig(VPS)
    owner(a, true)
    const p = a.store.create({ name: 'One' }, null)
    for (let i = 0; i < 3; i++) {
      await a.pass()
      expect((await b.pass()).pushed).toBe(0)
    }
    expect(b.log).toEqual(['projects/questions.json skipped: not a valid document'])
    expect(b.store.get(p.id)).toEqual(p)
    expect(hub.doc(DOC)?.content.toString()).toBe('{"enabled":true}')
    expect(on(a)).toBe(true)
  })
})

describe('the same name on both machines', () => {
  it('both projects live; the younger one gets another slug and folder, the same on both', async () => {
    const { a, b, settle, conflicts } = rig()
    const old = a.store.create({ name: 'Shop', board: 'shop' }, null)
    const young = b.store.create({ name: 'Shop', board: 'shop' }, null)
    await settle()
    expect(a.store.get(old.id)).toEqual(old)
    expect(a.store.get(young.id)).toEqual({ ...young, slug: 'shop-2', folder: 'shop-2', board: null })
    expect(conflicts()).toEqual([])
  })

  it('only the list decides, in any order; at the same time the greater id gives way', () => {
    const p = (id: string, over: Partial<Project> = {}): Project => ({ id, slug: 's', name: id, color: '#126fd4', description: '', folder: 's', board: null, createdBy: null, createdAt: 1, updatedAt: 1, archived: false, ...over })
    const list = [p('b'), p('a'), p('c', { slug: 's-2', folder: 'S/deep', createdAt: 9 }), p('d', { slug: 'own', folder: 'own' })]
    const changed = settleClashes(list)
    expect(changed.map((x) => [x.id, x.slug, x.folder])).toEqual([['b', 's-3', 's-3'], ['c', 's-2', 's-2']])
    const byId = (xs: Project[]) => [...xs].sort((x, y) => x.id.localeCompare(y.id))
    expect(byId(settleClashes([...list].reverse()))).toEqual(byId(changed))
    expect(settleClashes(list.map((x) => changed.find((c) => c.id === x.id) ?? x))).toEqual([])
  })
})

describe('the jobs of a project', () => {
  it('a job is linked under the id that it has on each machine, also when it comes after its project', async () => {
    const { a, b, hub, settle } = rig()
    a.jobs.write('default', [job('j1')])
    a.jobs.write('neo', [job('j2')])
    const p = a.store.create({ name: 'One' }, null)
    a.store.link(jobRef('default/j1'), p.id)
    a.store.link(jobRef('neo/j2'), p.id)
    await a.pass()
    await b.pass()
    // The project's document comes before those of the bot "neo".
    expect(b.jobLinks(p.id).sort()).toEqual([`default/${b.jobs.read('default')[0].id}`, `neo/${b.jobs.read('neo')[0].id}`])
    expect(b.jobs.read('neo')[0].id).toMatch(/^k/)
    expect(JSON.parse(hub.doc(`bot/default/projects/${p.id}.json`)!.content.toString()).jobs).toEqual([{ profile: 'default', uid: 'j1' }, { profile: 'neo', uid: 'j2' }])
    await settle()

    // Taken out on the other machine.
    b.store.link(jobRef(b.jobLinks(p.id).find((k) => k.startsWith('neo/'))!), null)
    await settle()
    expect(a.jobLinks(p.id)).toEqual(['default/j1'])
  })

  it('a refused job waits for its link, and the other machine keeps its own', async () => {
    const { a, b, settle } = rig()
    b.missing.add('/Users/x')
    a.jobs.write('neo', [job('j1', { workdir: '/Users/x' })])
    const p = a.store.create({ name: 'One' }, null)
    a.store.link(jobRef('neo/j1'), p.id)
    await settle()
    expect(b.jobs.read('neo')).toEqual([])
    expect([a.jobLinks(p.id), b.jobLinks(p.id)]).toEqual([['neo/j1'], ['neo/j1']])
    b.missing.clear()
    a.jobs.write('neo', [job('j1', { workdir: '/Users/x', prompt: 'y' })])
    await settle()
    expect(b.jobLinks(p.id)).toEqual([`neo/${b.jobs.read('neo')[0].id}`])
    expect(a.jobLinks(p.id)).toEqual(['neo/j1'])
  })

  it('put into two projects on the two machines, it stays in one', async () => {
    const { a, b, settle } = rig()
    a.jobs.write('neo', [job('j1')])
    const p = a.store.create({ name: 'One' }, null)
    const q = a.store.create({ name: 'Two' }, null)
    await settle()
    const there = b.jobs.read('neo')[0].id
    a.store.link(jobRef('neo/j1'), p.id)
    b.store.link(jobRef(`neo/${there}`), q.id)
    await settle()
    const owner = a.store.projectOf(jobRef('neo/j1'))
    expect([p.id, q.id]).toContain(owner)
    expect(b.store.projectOf(jobRef(`neo/${there}`))).toBe(owner)
  })

  it('a job deleted by a bot leaves no link, and does not hold up an edit of its project', async () => {
    const { a, b, settle } = rig()
    a.jobs.write('neo', [job('j1')])
    const p = a.store.create({ name: 'One' }, null)
    a.store.link(jobRef('neo/j1'), p.id)
    await settle()
    a.jobs.write('neo', [])
    await a.pass()
    a.store.update(p.id, { name: 'Edited' })
    await a.pass()
    await settle()
    expect([a.store.get(p.id)?.name, a.jobLinks(p.id), b.jobLinks(p.id)]).toEqual(['Edited', [], []])
  })

  it('a renamed bot keeps its jobs in the project, with an edit in the same pass', async () => {
    const { a, b, settle } = rig()
    a.jobs.write('neo', [job('j1')])
    const p = a.store.create({ name: 'One' }, null)
    a.store.link(jobRef('neo/j1'), p.id)
    await settle()
    fs.renameSync(join(a.home, 'profiles', 'neo'), join(a.home, 'profiles', 'leo'))
    a.sync.renamed('neo', 'leo')
    a.store.renameProfile('neo', 'leo')
    a.store.update(p.id, { name: 'Edited' })
    await settle()
    expect(a.jobLinks(p.id)).toEqual(['leo/j1'])
    expect(b.jobLinks(p.id)).toEqual([`leo/${b.jobs.read('leo')[0].id}`])
    expect(b.store.get(p.id)?.name).toBe('Edited')
  })
})

describe('the documents', () => {
  it('are of the main bot only, and their names cannot lead elsewhere', () => {
    const { a } = rig()
    a.store.create({ name: 'One' }, null)
    expect(a.projects.virtualDocs('neo')).toEqual([])
    expect(a.projects.virtualDocs('default')!.map((d) => d.rel)).toEqual(['projects/p_j1.json'])
    expect(isVirtualRel('projects/p_1.json')).toBe(true)
    for (const rel of ['projects/../x.json', 'projects/a/b.json', 'projects/.json', 'projects/x.txt']) expect(isVirtualRel(rel), rel).toBe(false)
  })

  it('one with a bad shape is skipped and logged, and is not deleted on the hub', async () => {
    const { a, hub, conflicts } = rig()
    const good = a.store.create({ name: 'One' }, null)
    const bad = {
      'p_x1.json': 'not json',
      'p_x2.json': JSON.stringify({ ...good, jobs: [] }),
      'p_x3.json': JSON.stringify({ ...good, id: 'p_x3' }),
      'p_x4.json': JSON.stringify({ ...good, id: 'p_x4', folder: '../out', jobs: [] }),
      'p_x5.json': JSON.stringify({ ...good, id: 'p_x5', jobs: [{ profile: '../x', uid: 'j' }] }),
      'settings.json': '{"enabled":"no"}',
      'questions.json': '{"enabled":1}'
    }
    for (const [name, text] of Object.entries(bad)) putDoc(hub, `projects/${name}`, text)
    await a.pass()
    await a.pass()
    expect(a.all()).toEqual([good])
    expect(a.store.enabled()).toBe(true)
    expect(a.prefs.get().botsAnswerQuestions).toBeUndefined()
    expect(a.log).toEqual(Object.keys(bad).map((name) => `projects/${name} skipped: not a valid document`))
    for (const name of Object.keys(bad)) expect(hub.doc(`bot/default/projects/${name}`), name).not.toBeNull()
    expect(conflicts()).toEqual([])
  })

  it('nobody is told of a change when a document brings none', async () => {
    const { a } = rig()
    a.store.create({ name: 'One' }, null)
    const changed = vi.fn()
    a.store.on('changed', changed)
    await a.pass()
    await a.pass()
    expect(changed).not.toHaveBeenCalled()
  })
})
