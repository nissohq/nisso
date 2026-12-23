// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { APP_NAMES } from '../../shared/coexist'
import { sqliteSnapshot } from '../move/nisso'
import { applySeed, collectSeed, mergeEnv, readSeedManifest, seedCounts, SEED_MANIFEST, sharedConfig, sharedEnv } from './seed'

const dirs: string[] = []
const tmp = (p = 'seed-'): string => {
  const d = fs.mkdtempSync(join(os.tmpdir(), p))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const put = (file: string, text: string): void => {
  fs.mkdirSync(join(file, '..'), { recursive: true })
  fs.writeFileSync(file, text)
}

function memoryDb(home: string, live: number, retracted = 0): void {
  fs.mkdirSync(join(home, 'nisso_memory'), { recursive: true })
  const db = new DatabaseSync(join(home, 'nisso_memory', 'memory.db'))
  db.exec('CREATE TABLE memories (id INTEGER PRIMARY KEY, text TEXT, retracted_at INTEGER)')
  for (let i = 0; i < live; i++) db.prepare('INSERT INTO memories (text) VALUES (?)').run(`m${i}`)
  for (let i = 0; i < retracted; i++) db.prepare('INSERT INTO memories (text, retracted_at) VALUES (?, 1)').run(`r${i}`)
  db.close()
}

/** A Mac engine home with the main bot and one more, skills, keys, engine settings, the app MCP and memory. */
function macHome(): string {
  const h = tmp('mac-')
  put(join(h, 'config.yaml'), `# owner's note\nmodel:\n  default: x\nmcp_servers:\n  ${APP_NAMES.appMcp}:\n    url: http://127.0.0.1:1/mcp/${'a'.repeat(64)}\n  agenda:\n    command: osascript\n`)
  put(join(h, 'SOUL.md'), 'Main bot')
  put(join(h, '.env'), 'OPENAI_API_KEY=sk-mac\nHERMES_HOME=/Users/x\nTELEGRAM_BOT_TOKEN=123:abc\n')
  put(join(h, 'skills', 'note', 'SKILL.md'), '# note')
  put(join(h, 'skills', '.curator_state'), 'local')
  put(join(h, 'sessions', 's1.json'), 'a chat: never shared')
  put(join(h, 'state.db'), 'runs')
  memoryDb(h, 3, 1)
  const k = join(h, 'profiles', 'finder')
  put(join(k, 'config.yaml'), 'model:\n  default: y\n')
  put(join(k, 'SOUL.md'), 'Researcher')
  put(join(k, 'skills', 'web', 'SKILL.md'), '# web')
  put(join(k, 'skills', 'web', 'big.bin'), 'x'.repeat(10))
  put(join(k, 'memories', 'MEMORY.md'), 'fact one\n§\nfact two')
  put(join(k, 'workspace', 'out.txt'), 'local work')
  memoryDb(k, 2)
  return h
}

const snapshot = async (home: string, out: string): Promise<void> => sqliteSnapshot(home, out)

describe('the shared forms', () => {
  it('config.yaml loses only the app MCP entry; .env only engine settings', () => {
    const c = sharedConfig(`# keep\nmcp_servers:\n  ${APP_NAMES.appMcp}:\n    url: u\n  other:\n    url: v\n`)
    expect(c).toContain('# keep')
    expect(c).toContain('other')
    expect(c).not.toContain(APP_NAMES.appMcp)
    expect(sharedEnv('A=1\nHERMES_HOME=/x\nPATH=/bin\n# c\nexport B=2\n')).toBe('A=1\nexport B=2\n')
  })

  it('a merged .env keeps the receiver\'s engine settings and other keys', () => {
    expect(mergeEnv('HERMES_HOME=/vps\nOLD=1\nA=0\n', 'A=1\nB=2\n')).toBe('HERMES_HOME=/vps\nOLD=1\nA=1\nB=2\n')
  })
})

describe('seed: Mac -> VPS', () => {
  it('copies the shared set (no runs, no workspace, no engine settings) and the memory, then counts match', async () => {
    const mac = macHome()
    const out = join(tmp(), 'seed')
    const m = await collectSeed({ home: mac, profiles: ['default', 'finder'], out, snapshot, nissoMemory: true })
    const rels = m.bots.flatMap((b) => b.files.map((f) => `${b.name}/${f.rel}`))
    expect(rels).toEqual([
      'default/.env',
      'default/SOUL.md',
      'default/config.yaml',
      'default/skills/note/SKILL.md',
      'finder/SOUL.md',
      'finder/config.yaml',
      'finder/memories/MEMORY.md',
      'finder/skills/web/SKILL.md',
      'finder/skills/web/big.bin'
    ])
    expect(fs.readFileSync(join(out, 'files', 'default', '.env'), 'utf8')).not.toContain('HERMES_HOME')
    expect(fs.readFileSync(join(out, 'files', 'default', 'config.yaml'), 'utf8')).not.toContain('/mcp/')
    expect(seedCounts(m)).toEqual({ bots: 2, skills: 2, memories: 5 })

    const vps = tmp('vps-')
    put(join(vps, '.env'), 'HERMES_HOME=/home/hermesapp/brain/engine/home\nOPENAI_API_KEY=sk-old\n')
    put(join(vps, 'config.yaml'), `mcp_servers:\n  ${APP_NAMES.appMcp}:\n    url: http://127.0.0.1:47804/mcp/${'b'.repeat(64)}\n`)
    put(join(vps, '.skills_prompt_snapshot.json'), '{}')
    const createProfile = vi.fn(async (name: string) => void fs.mkdirSync(join(vps, 'profiles', name), { recursive: true }))
    const backupDir = join(tmp(), 'backup')
    const counts = await applySeed({ dir: out, home: vps, backupDir, createProfile })
    expect(counts).toEqual(seedCounts(m))
    expect(createProfile).toHaveBeenCalledWith('finder')
    const env = fs.readFileSync(join(vps, '.env'), 'utf8')
    expect(env).toContain('HERMES_HOME=/home/hermesapp/brain/engine/home')
    expect(env).toContain('OPENAI_API_KEY=sk-mac')
    expect(env).toContain('TELEGRAM_BOT_TOKEN=123:abc')
    const cfg = fs.readFileSync(join(vps, 'config.yaml'), 'utf8')
    expect(cfg).toContain('b'.repeat(64))
    expect(cfg).toContain('agenda')
    expect(cfg).toContain("# owner's note")
    expect(fs.readFileSync(join(backupDir, 'default', '.env'), 'utf8')).toContain('sk-old')
    expect(fs.existsSync(join(vps, 'sessions'))).toBe(false)
    expect(fs.existsSync(join(vps, 'profiles', 'finder', 'workspace'))).toBe(false)
    expect(fs.existsSync(join(vps, '.skills_prompt_snapshot.json'))).toBe(false)
    expect(fs.statSync(join(vps, '.env')).mode & 0o777).toBe(0o600)
  })

  it('leaves a skill\'s own Python environment behind, and brings back no bundled skill the owner had removed', async () => {
    const mac = macHome()
    const env = join(mac, 'profiles', 'finder', 'skills', 'ads', '.venv')
    put(join(env, 'pyvenv.cfg'), 'home = /opt/homebrew')
    put(join(env, 'lib', 'SKILL.md'), 'not a skill')
    put(join(mac, 'profiles', 'finder', 'skills', 'ads', 'SKILL.md'), 'ads')
    const out = join(tmp(), 'seed')
    const m = await collectSeed({ home: mac, profiles: ['finder'], out, snapshot, nissoMemory: false })
    expect(m.bots[0].files.map((f) => f.rel).filter((r) => r.includes('ads'))).toEqual(['skills/ads/SKILL.md'])
    const vps = tmp('vps-')
    const createProfile = async (name: string) => put(join(vps, 'profiles', name, 'skills', 'bundled', 'SKILL.md'), 'bundled')
    expect(await applySeed({ dir: out, home: vps, backupDir: tmp(), createProfile })).toEqual(seedCounts(m))
    expect(fs.existsSync(join(vps, 'profiles', 'finder', 'skills', 'bundled', 'SKILL.md'))).toBe(false)
    // Again onto the same VPS: what a bot there has more of is its own, and no reason to stop.
    put(join(vps, 'profiles', 'finder', 'skills', 'own', 'SKILL.md'), 'made there')
    expect(await applySeed({ dir: out, home: vps, backupDir: tmp(), createProfile })).toEqual(seedCounts(m))
    expect(fs.existsSync(join(vps, 'profiles', 'finder', 'skills', 'own', 'SKILL.md'))).toBe(true)
  })

  it('refuses a seed whose file does not match its manifest, or names a path outside the shared set', async () => {
    const mac = macHome()
    const out = join(tmp(), 'seed')
    await collectSeed({ home: mac, profiles: ['default'], out, snapshot, nissoMemory: false })
    fs.appendFileSync(join(out, 'files', 'default', 'SOUL.md'), 'tampered')
    const vps = tmp('vps-')
    await expect(applySeed({ dir: out, home: vps, backupDir: tmp(), createProfile: async () => undefined })).rejects.toThrow(/does not match/)
    expect(fs.existsSync(join(vps, 'SOUL.md'))).toBe(false)
    const m = JSON.parse(fs.readFileSync(join(out, SEED_MANIFEST), 'utf8'))
    m.bots[0].files[0].rel = 'sessions/x.json'
    fs.writeFileSync(join(out, SEED_MANIFEST), JSON.stringify(m))
    await expect(applySeed({ dir: out, home: vps, backupDir: tmp(), createProfile: async () => undefined })).rejects.toThrow(/unsafe/)
  })

  it('leaves a file over the size limit on the Mac and lists it', async () => {
    const mac = macHome()
    put(join(mac, 'skills', 'huge', 'model.bin'), 'x'.repeat(5 * 1024 * 1024 + 1))
    const m = await collectSeed({ home: mac, profiles: ['default'], out: join(tmp(), 's'), snapshot, nissoMemory: false })
    expect(m.bots[0].skipped).toEqual(['skills/huge/model.bin'])
  })

  it("lists no messaging platforms; an older Nisso's manifest that lists them is read without error", async () => {
    const mac = macHome()
    const out = join(tmp(), 's')
    const m = await collectSeed({ home: mac, profiles: ['default'], out, snapshot, nissoMemory: false })
    expect('gateways' in m).toBe(false)
    expect('gateways' in JSON.parse(fs.readFileSync(join(out, SEED_MANIFEST), 'utf8'))).toBe(false)
    fs.writeFileSync(join(out, SEED_MANIFEST), JSON.stringify({ ...m, gateways: [{ profile: 'default', platform: 'telegram' }] }))
    expect(readSeedManifest(out).bots.map((b) => b.name)).toEqual(['default'])
  })
})
