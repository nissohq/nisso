// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { APP_NAMES } from '../../shared/coexist'
import { StateFile } from '../state-file'
import { drainProjectEvents, EVENTS_FILE, INDEX_FILE, keepProjectEvents, writeProjectIndex } from './index-file'
import { ProjectStore } from './store'

let home: string
let store: ProjectStore
beforeEach(() => {
  const tmp = mkdtempSync(join(os.tmpdir(), 'projects-index-'))
  home = join(tmp, 'home')
  mkdirSync(home)
  let n = 0
  store = new ProjectStore(new StateFile(join(tmp, 'nisso-projects.json')), { newId: () => `p_${++n}` })
})
afterEach(() => rmSync(join(home, '..'), { recursive: true, force: true }))

const read = () => JSON.parse(readFileSync(join(home, INDEX_FILE), 'utf8'))
const write = (root: string | null = '/docs') => {
  writeProjectIndex(home, store, root)
  return read()
}

describe('writeProjectIndex', () => {
  it('holds what the bots need', () => {
    const p = store.create({ name: 'Webshop', description: 'Sells bread.', board: 'shop' }, null)
    store.link({ kind: 'session', key: 'default/s1' }, p.id)
    store.link({ kind: 'session', key: 'neo/out' }, null)
    store.link({ kind: 'job', key: 'neo/j1' }, p.id)
    store.link({ kind: 'task', key: 'main/t1' }, p.id)
    store.link({ kind: 'task', key: 'shop/t2' }, null)
    store.link({ kind: 'app', key: 'menu' }, p.id)
    expect(write()).toEqual({
      v: 1,
      enabled: true,
      projects: { p_1: { name: 'Webshop', description: 'Sells bread.', folder: '/docs/webshop', board: 'shop', rev: expect.stringMatching(/^[0-9a-f]{12}$/) } },
      sessions: { 'default/s1': 'p_1', 'neo/out': '' },
      jobs: { 'neo/j1': 'p_1' },
      tasks: { 'main/t1': 'p_1', 'shop/t2': '' },
      boards: { shop: 'p_1' }
    })
    expect(statSync(join(home, INDEX_FILE)).mode & 0o777).toBe(0o600)
    expect(readdirSync(home)).toEqual([INDEX_FILE])
  })

  it('only what the bots are told makes a new revision', () => {
    const { id } = store.create({ name: 'Webshop' }, null)
    const rev = () => write().projects[id].rev
    const first = rev()
    store.update(id, { color: '#b3261e' })
    expect(rev()).toBe(first)
    const seen = new Set([first])
    for (const patch of [{ description: 'x' }, { name: 'Shop' }, { folder: 'other' }, { board: 'b' }]) {
      store.update(id, patch)
      seen.add(rev())
    }
    expect(seen.size).toBe(5)
  })

  it('without a documents folder there is none', () => {
    store.create({ name: 'Webshop' }, null)
    expect(write(null).projects.p_1.folder).toBeNull()
  })

  it('an archived project is left out, and what is in it does not fall back to another one', () => {
    const p = store.create({ name: 'Old', board: 'old' }, null)
    store.link({ kind: 'session', key: 'neo/s1' }, p.id)
    store.link({ kind: 'job', key: 'neo/j1' }, p.id)
    store.link({ kind: 'task', key: 'main/t1' }, p.id)
    store.update(p.id, { archived: true })
    expect(write()).toEqual({ v: 1, enabled: true, projects: {}, sessions: { 'neo/s1': '' }, jobs: {}, tasks: { 'main/t1': '' }, boards: {} })
  })

  it('says nothing of the projects when they are off', () => {
    store.create({ name: 'Webshop' }, null)
    store.setEnabled(false)
    expect(write()).toEqual({ v: 1, enabled: false })
  })

  it('leaves a file that is right alone, and repairs one that is not', () => {
    store.create({ name: 'Webshop' }, null)
    const good = write()
    const { ino } = statSync(join(home, INDEX_FILE))
    write()
    expect(statSync(join(home, INDEX_FILE)).ino).toBe(ino)
    writeFileSync(join(home, INDEX_FILE), '{')
    expect(write()).toEqual(good)
  })

  it('does not make the home of an engine that is not installed yet', () => {
    rmSync(home, { recursive: true })
    writeProjectIndex(home, store, '/docs')
    expect(existsSync(home)).toBe(false)
  })
})

describe('drainProjectEvents', () => {
  const file = () => join(home, EVENTS_FILE)
  const line = (job: string) => `\n${JSON.stringify({ profile: 'neo', job, session: 's1' })}\n`
  const event = (job: string) => ({ profile: 'neo', job, session: 's1' })

  it('gives each event once', () => {
    expect(drainProjectEvents(home)).toEqual([])
    appendFileSync(file(), line('a') + line('b'))
    expect(drainProjectEvents(home)).toEqual([event('a'), event('b')])
    expect(drainProjectEvents(home)).toEqual([])
    appendFileSync(file(), line('c'))
    expect(drainProjectEvents(home)).toEqual([event('c')])
    expect(readdirSync(home)).toEqual([])
  })

  it('a half-written last line stays for the next drain', () => {
    const b = line('b')
    appendFileSync(file(), line('a') + b.slice(0, 20))
    expect(drainProjectEvents(home)).toEqual([event('a')])
    expect(drainProjectEvents(home)).toEqual([])
    appendFileSync(file(), b.slice(20) + line('c'))
    expect(drainProjectEvents(home)).toEqual([event('b'), event('c')])
  })

  it('skips what is no event, and keeps the project that the plugin saw', () => {
    appendFileSync(file(), ['no json', '[]', 'null', '{"profile":"neo","job":5,"session":"s"}', '{"profile":"neo","job":"a","session":"s1","project":"p_1","x":1}', ''].join('\n'))
    expect(drainProjectEvents(home)).toEqual([{ ...event('a'), project: 'p_1' }])
  })
})

describe('a notes file that the app did not expect', () => {
  const file = () => join(home, EVENTS_FILE)
  const note = (job: string) => `\n${JSON.stringify({ profile: 'neo', job, session: 's1' })}\n`
  beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => undefined))
  afterEach(() => vi.restoreAllMocks())

  it.each([EVENTS_FILE, `${EVENTS_FILE}.taken`])('a link is removed, not followed (%s)', (name) => {
    const other = join(home, '..', 'other')
    writeFileSync(other, note('x'))
    symlinkSync(other, join(home, name))
    expect(drainProjectEvents(home)).toEqual([])
    expect(readFileSync(other, 'utf8')).toBe(note('x'))
    expect(readdirSync(home)).toEqual([])
  })

  it('a pipe holds nothing up', () => {
    execFileSync('mkfifo', [file()])
    expect(drainProjectEvents(home)).toEqual([])
    expect(readdirSync(home)).toEqual([])
  })

  it.each([EVENTS_FILE, `${EVENTS_FILE}.taken`])('a folder is put aside with all that is in it (%s)', (name) => {
    mkdirSync(join(home, name))
    expect(drainProjectEvents(home)).toEqual([])
    expect(readdirSync(home)).toEqual([])
    mkdirSync(join(home, name))
    writeFileSync(join(home, name, 'precious'), 'x')
    expect(drainProjectEvents(home)).toEqual([])
    const [aside, ...rest] = readdirSync(home)
    expect(rest).toEqual([])
    expect(readFileSync(join(home, aside, 'precious'), 'utf8')).toBe('x')
    appendFileSync(file(), note('a'))
    expect(drainProjectEvents(home).map((e) => e.job)).toEqual(['a'])
  })

  it('of a huge file only the beginning is read', () => {
    writeFileSync(file(), note('a') + 'x'.repeat(300 * 1024) + note('b'))
    expect(drainProjectEvents(home).map((e) => e.job)).toEqual(['a'])
    expect(readdirSync(home)).toEqual([])
  })

  it('the index may be a pipe too', () => {
    execFileSync('mkfifo', [join(home, INDEX_FILE)])
    expect(write()).toMatchObject({ enabled: true })
  })

  it('what an earlier drain left is given also when the new notes cannot be read', () => {
    writeFileSync(`${file()}.taken`, note('a'))
    writeFileSync(file(), note('b'))
    chmodSync(file(), 0o000)
    expect(drainProjectEvents(home).map((e) => e.job)).toEqual(['a'])
    const left = readdirSync(home)
    expect(left).toHaveLength(1)
    chmodSync(join(home, left[0]), 0o600)
    expect(drainProjectEvents(home).map((e) => e.job)).toEqual(['b'])
  })
})

describe('keepProjectEvents', () => {
  const DAY = 86_400_000
  const e = (job: string) => ({ profile: 'neo', job, session: 's1' })

  it('gives them again for a day from the first time', () => {
    keepProjectEvents(home, [e('a')], 1000)
    const [a] = drainProjectEvents(home)
    expect(a).toEqual({ ...e('a'), since: 1000 })
    keepProjectEvents(home, [a], 1000 + DAY)
    const [again] = drainProjectEvents(home)
    expect(again.since).toBe(1000)
    keepProjectEvents(home, [again], 1001 + DAY)
    expect(drainProjectEvents(home)).toEqual([])
  })

  it('a time that has not come yet counts from now', () => {
    keepProjectEvents(home, [{ ...e('a'), since: 9e15 }], 5)
    expect(drainProjectEvents(home)[0].since).toBe(5)
  })

  it('keeps at most 200, the newest', () => {
    keepProjectEvents(home, Array.from({ length: 250 }, (_, i) => e(`j${i}`)), 1)
    const kept = drainProjectEvents(home)
    expect([kept.length, kept[199].job]).toEqual([200, 'j249'])
  })
})

it('the plugin knows the files and the tool names of this app', () => {
  const py = readFileSync(join(import.meta.dirname, '../../../engine/plugins/nisso_projects/context.py'), 'utf8')
  expect(py).toContain(`INDEX_FILE = "${INDEX_FILE}"`)
  expect(py).toContain(`EVENTS_FILE = "${EVENTS_FILE}"`)
  // As the engine names the tools of an MCP server.
  expect(py).toContain(`TOOL_PREFIX = "mcp__${APP_NAMES.appMcp.replace(/[^A-Za-z0-9_]/g, '_')}__"`)
})
