// @vitest-environment node
import fs from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { isolateHome } from '../engine/fixtures'
import { DROP_AFTER_COPY, EXCLUDE_TOP, IN_PROGRESS, migrateUserData, needsMigration, readMarker } from './copy'

const OLD_PREFS = { prefsVersion: 2, ownerName: 'Test', loginItemConfigured: true, onboarding: { status: 'done' }, engine: { mode: 'external', memory: true } }

/** A fixture old userData (under an isolated HOME) and the new dir's path. */
function fixture() {
  const home = isolateHome()
  const support = join(home, 'Library', 'Application Support')
  const oldDir = join(support, 'old-app')
  const newDir = join(support, 'new-app')
  const w = (rel: string, body: string) => {
    fs.mkdirSync(join(oldDir, rel, '..'), { recursive: true })
    fs.writeFileSync(join(oldDir, rel), body)
  }
  w('prefs.json', JSON.stringify(OLD_PREFS))
  w('state.json', '{"a":1}')
  w('goals.json', '[]')
  w('published-apps/a/v1/index.html', '<h1>a</h1>')
  w('mobile-vapid.json', '{"publicKey":"p"}')
  w('mcp.json', '{"secret":"s"}')
  w('tokens.bin', 'TOKENS')
  w('engine/serve-token.bin', 'SERVE')
  w('engine/keep.json', '{}')
  w('Cache/x', 'c')
  w('GPUCache/y', 'g')
  w('Code Cache/z', 'cc')
  w('DawnWebGPUCache/w', 'd')
  w('doc-history/1.json', '{"v":1}')
  fs.symlinkSync('myhost-999999', join(oldDir, 'SingletonLock'))
  // Old files get an old mtime, so "unchanged" also catches a touch.
  const past = new Date('2025-01-01T00:00:00Z')
  for (const rel of ['prefs.json', 'state.json', 'tokens.bin']) fs.utimesSync(join(oldDir, rel), past, past)
  return { home, oldDir, newDir }
}

/** Like fixtures' snapshotTree, but a (dangling) symlink is recorded by its target instead of followed. */
function snapshotTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string, rel: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isSymbolicLink()) out[r] = `link:${fs.readlinkSync(p)}`
      else if (e.isDirectory()) {
        out[r] = 'dir'
        walk(p, r)
      } else out[r] = createHash('sha256').update(fs.readFileSync(p)).digest('hex')
    }
  }
  if (fs.existsSync(dir)) walk(dir, '')
  return out
}

const mtimes = (dir: string): Record<string, number> => {
  const out: Record<string, number> = {}
  const walk = (d: string, rel: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name
      out[r] = fs.lstatSync(join(d, e.name)).mtimeMs
      if (e.isDirectory()) walk(join(d, e.name), r)
    }
  }
  walk(dir, '')
  return out
}

describe('userData migration (copy only)', () => {
  it('exclusions and drops are the agreed lists', () => {
    expect(EXCLUDE_TOP.map(String)).toEqual(['/^Singleton/', '/^Cache$/', '/^Code Cache$/', '/^GPUCache$/', '/^Dawn/'])
    expect(DROP_AFTER_COPY).toEqual(['tokens.bin', 'engine/serve-token.bin'])
  })

  it('copies everything but the exclusions', () => {
    const { oldDir, newDir } = fixture()
    migrateUserData({ oldDir, newDir, now: () => 1000 })
    const before = snapshotTree(oldDir)
    const after = snapshotTree(newDir)
    for (const rel of ['state.json', 'goals.json', 'published-apps/a/v1/index.html', 'mobile-vapid.json', 'mcp.json', 'engine/keep.json', 'doc-history/1.json']) {
      expect(after[rel]).toBe(before[rel])
    }
    for (const gone of ['Cache', 'GPUCache', 'Code Cache', 'DawnWebGPUCache', 'SingletonLock', 'tokens.bin', 'engine/serve-token.bin']) {
      expect(fs.existsSync(join(newDir, gone))).toBe(false)
    }
    expect(fs.readdirSync(join(newDir, '..')).filter((n) => n.includes('.migrating-'))).toEqual([])
  })

  it('old dir unchanged', () => {
    const { oldDir, newDir } = fixture()
    const tree = snapshotTree(oldDir)
    const times = mtimes(oldDir)
    migrateUserData({ oldDir, newDir })
    expect(snapshotTree(oldDir)).toEqual(tree)
    expect(mtimes(oldDir)).toEqual(times)
    expect(fs.readlinkSync(join(oldDir, 'SingletonLock'))).toBe('myhost-999999')
  })

  it('login item is configured again in the new app', () => {
    const { oldDir, newDir } = fixture()
    migrateUserData({ oldDir, newDir })
    const copied = JSON.parse(fs.readFileSync(join(newDir, 'prefs.json'), 'utf8'))
    expect(copied).toEqual({ ...OLD_PREFS, loginItemConfigured: false })
    expect(JSON.parse(fs.readFileSync(join(oldDir, 'prefs.json'), 'utf8')).loginItemConfigured).toBe(true)
  })

  it('marker lists files and sizes', () => {
    const { oldDir, newDir } = fixture()
    expect(readMarker(newDir)).toBeNull()
    const m = migrateUserData({ oldDir, newDir, now: () => 1234 })
    expect(m.from).toBe(oldDir)
    expect(m.at).toBe(1234)
    expect(m.files).toContainEqual({ path: 'state.json', bytes: 7 })
    expect(m.files).toContainEqual({ path: 'published-apps/a/v1/index.html', bytes: 10 })
    expect(m.files.map((f) => f.path)).not.toContain('tokens.bin')
    expect(m.files.map((f) => f.path)).not.toContain('migrated-from.json')
    expect(readMarker(newDir)).toEqual(m)
  })

  it('an existing (Electron-made) new dir is merged into, the marker comes last', () => {
    const { oldDir, newDir } = fixture()
    fs.mkdirSync(join(newDir, 'Local Storage'), { recursive: true })
    migrateUserData({ oldDir, newDir })
    expect(fs.existsSync(join(newDir, 'Local Storage'))).toBe(true)
    expect(fs.existsSync(join(newDir, 'state.json'))).toBe(true)
    expect(readMarker(newDir)).not.toBeNull()
  })

  it('interrupted copy is redone', () => {
    const { oldDir, newDir } = fixture()
    const leftover = `${newDir}.migrating-999`
    fs.mkdirSync(leftover, { recursive: true })
    fs.writeFileSync(join(leftover, 'state.json'), 'half')
    expect(needsMigration({ oldDir, newDir, renamed: true })).toBe(true)
    migrateUserData({ oldDir, newDir })
    expect(fs.existsSync(leftover)).toBe(false)
    expect(fs.readFileSync(join(newDir, 'state.json'), 'utf8')).toBe('{"a":1}')
    expect(readMarker(newDir)).not.toBeNull()
    expect(needsMigration({ oldDir, newDir, renamed: true })).toBe(false)
  })

  it('needsMigration is false when not renamed, without old prefs, with a marker, or with new prefs', () => {
    const { oldDir, newDir } = fixture()
    expect(needsMigration({ oldDir, newDir, renamed: true })).toBe(true)
    expect(needsMigration({ oldDir, newDir, renamed: false })).toBe(false)
    expect(needsMigration({ oldDir: join(oldDir, 'nope'), newDir, renamed: true })).toBe(false)
    fs.mkdirSync(newDir, { recursive: true })
    fs.writeFileSync(join(newDir, 'prefs.json'), '{}')
    expect(needsMigration({ oldDir, newDir, renamed: true })).toBe(false)
    fs.rmSync(join(newDir, 'prefs.json'))
    fs.writeFileSync(join(newDir, 'migrated-from.json'), '{}')
    expect(needsMigration({ oldDir, newDir, renamed: true })).toBe(false)
  })

  it('same dir never migrates', () => {
    const { oldDir } = fixture()
    expect(needsMigration({ oldDir, newDir: oldDir, renamed: true })).toBe(false)
    expect(() => migrateUserData({ oldDir, newDir: oldDir })).toThrow()
  })

  it('the same folder through a symlink is still the same folder', () => {
    const { oldDir } = fixture()
    const alias = join(oldDir, '..', 'alias-app')
    fs.symlinkSync(oldDir, alias)
    expect(needsMigration({ oldDir, newDir: alias, renamed: true })).toBe(false)
    expect(() => migrateUserData({ oldDir, newDir: alias })).toThrow(/same folder/)
    expect(fs.existsSync(join(oldDir, '.migrating'))).toBe(false)
  })
})

describe('a half-done migration is redone (review C2)', () => {
  it('killed mid-move: the in-progress marker stays, prefs.json is not there yet, and the next run completes', () => {
    const { oldDir, newDir } = fixture()
    let n = 0
    const failingRename = (a: fs.PathLike, b: fs.PathLike) => {
      if (++n === 3) throw Object.assign(new Error('killed'), { code: 'EINTR' })
      fs.renameSync(a, b)
    }
    expect(() => migrateUserData({ oldDir, newDir, fsOps: { rename: failingRename } })).toThrow('killed')
    expect(fs.existsSync(join(newDir, IN_PROGRESS))).toBe(true)
    expect(fs.existsSync(join(newDir, 'prefs.json'))).toBe(false)
    expect(readMarker(newDir)).toBeNull()
    expect(needsMigration({ oldDir, newDir, renamed: true })).toBe(true)
    migrateUserData({ oldDir, newDir })
    expect(fs.existsSync(join(newDir, IN_PROGRESS))).toBe(false)
    for (const rel of ['state.json', 'goals.json', 'published-apps/a/v1/index.html', 'doc-history/1.json']) expect(fs.existsSync(join(newDir, rel))).toBe(true)
    expect(JSON.parse(fs.readFileSync(join(newDir, 'prefs.json'), 'utf8')).loginItemConfigured).toBe(false)
    expect(needsMigration({ oldDir, newDir, renamed: true })).toBe(false)
  })

  it('prefs.json arrives last and atomically, after every other entry', () => {
    const { oldDir, newDir } = fixture()
    const order: string[] = []
    const rename = (a: fs.PathLike, b: fs.PathLike) => {
      order.push(String(b).slice(newDir.length + 1))
      fs.renameSync(a, b)
    }
    migrateUserData({ oldDir, newDir, fsOps: { rename } })
    const prefsAt = order.indexOf('prefs.json')
    expect(prefsAt).toBeGreaterThan(0)
    expect(order.slice(prefsAt + 1).every((x) => x === 'migrated-from.json')).toBe(true)
    expect(fs.readdirSync(newDir).filter((x) => x.endsWith('.tmp'))).toEqual([])
  })

  it('an in-progress marker wins over existing new prefs and a done marker', () => {
    const { oldDir, newDir } = fixture()
    migrateUserData({ oldDir, newDir })
    fs.writeFileSync(join(newDir, IN_PROGRESS), '')
    fs.rmSync(join(newDir, 'goals.json'))
    expect(needsMigration({ oldDir, newDir, renamed: true })).toBe(true)
    migrateUserData({ oldDir, newDir })
    expect(fs.existsSync(join(newDir, 'goals.json'))).toBe(true)
    expect(needsMigration({ oldDir, newDir, renamed: true })).toBe(false)
  })
})
