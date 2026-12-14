// @vitest-environment node
import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { MemoryBackend } from '../../shared/engine'
import { SYNC_PROTOCOL } from '../../shared/sync'
import { fts5Python, NISSO_CLI } from '../../main/memory/fixtures'
import type { RunCli } from '../../main/memory/sink'
import { fileSecretBox } from '../secret-box'
import { hubClient, HubUnreachable } from './client'
import type { LocalGateway } from './gateway'
import { createHub } from './hub'
import { openHubStore, type HubStore } from './hub-store'
import { ENTRY_DELIMITER, memEntries, mergeMemFile, mergeMemory, type MemoryRow } from './memory-items'
import { openMemStore, type MemStore } from './memory-store'
import { memorySync, readMemoryState, type MemoryHub } from './memory-sync'
import { newPairSecrets, writeHubPair } from './pair'

const MAC = 'mac-1'
const VPS = 'vps-1'
const PLUGINS = resolve(__dirname, '../../../engine/plugins')
const py = fts5Python()

const dirs: string[] = []
const stores: { close(): void }[] = []
const servers: http.Server[] = []
afterEach(() => {
  for (const s of servers.splice(0)) s.close()
  for (const s of stores.splice(0)) s.close()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const tmp = (p: string) => {
  const d = fs.mkdtempSync(join(os.tmpdir(), p))
  dirs.push(d)
  return d
}

/** The plugin's real CLI (python3 with FTS5), as the app runs the core pack's. */
const run: RunCli = (args, stdin) =>
  new Promise((res, rej) => {
    const child = execFile(py as string, ['-I', NISSO_CLI, ...args], { timeout: 60_000 }, (err, stdout) => {
      if (err && !stdout) return rej(err)
      res({ code: err ? 1 : 0, stdout: String(stdout) })
    })
    child.stdin?.end(stdin)
  })

const cli = (home: string, args: string[], input = '') => execFileSync(py as string, ['-I', NISSO_CLI, args[0], '--home', home, ...args.slice(1)], { input, encoding: 'utf8' })

/** Runs a few lines against a home's Store (retract, update) the way the agent's tools would. */
function store(home: string, code: string): string {
  const script = `
import sys, json
sys.path.insert(0, sys.argv[1])
from pathlib import Path
from nisso_memory.store import Store, db_path
s = Store(db_path(Path(sys.argv[2])))
${code}
s.close()
`
  return execFileSync(py as string, ['-I', '-c', script, PLUGINS, home], { encoding: 'utf8' })
}

function rows(home: string, where = 'retracted_at IS NULL'): { content: string; uid: string; origin: string | null; retracted_at: number | null }[] {
  const db = new DatabaseSync(join(home, 'nisso_memory', 'memory.db'), { readOnly: true })
  try {
    return db.prepare(`SELECT content, uid, origin, retracted_at FROM memories WHERE ${where} ORDER BY content`).all() as never
  } finally {
    db.close()
  }
}
const live = (home: string) => rows(home).map((r) => r.content)

function rig() {
  const mem = openMemStore(tmp('hub-'))
  stores.push(mem)
  const machine = (self: string, isVps: boolean) => {
    const home = tmp(`${self}-home-`)
    fs.mkdirSync(join(home, 'profiles'), { recursive: true })
    const syncDir = tmp(`${self}-sync-`)
    let down = false
    let backend: MemoryBackend = 'nisso'
    const events: boolean[] = []
    const guard = () => {
      if (down) throw new HubUnreachable('down')
    }
    const hub: MemoryHub = {
      memChanges: async (since, b) => {
        guard()
        mem.setBackend(self, b)
        return mem.changes(since, 3)
      },
      memPush: async (bot, items, b) => {
        guard()
        mem.setBackend(self, b)
        return mem.push(self, bot, items)
      },
      memFile: async (bot, name, text, rev) => {
        guard()
        return mem.pushFile(self, bot, name, text, rev)
      },
      now: Date.now
    }
    const sync = memorySync({
      syncDir,
      self,
      isVps,
      hub,
      local: { home: () => home, profiles: () => ['default', ...fs.readdirSync(join(home, 'profiles'))], run, backend: () => backend },
      events: { differs: (on) => events.push(on) }
    })
    const bot = (name: string) => (name === 'default' ? home : join(home, 'profiles', name))
    return {
      self,
      home,
      syncDir,
      sync,
      events,
      bot,
      save: (text: string, name = 'default') => cli(bot(name), ['save'], text),
      memFile: (name: string, text: string, b = 'default') => {
        fs.mkdirSync(join(bot(b), 'memories'), { recursive: true })
        fs.writeFileSync(join(bot(b), 'memories', name), text)
      },
      readMemFile: (name: string, b = 'default') => fs.readFileSync(join(bot(b), 'memories', name), 'utf8'),
      setDown: (v: boolean) => (down = v),
      setBackend: (b: MemoryBackend) => (backend = b)
    }
  }
  const mac = machine(MAC, false)
  const vps = machine(VPS, true)
  /** Passes on both until nothing moves (dedup retractions travel one more round). */
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      await vps.sync.pass()
      await mac.sync.pass()
    }
  }
  return { mem, mac, vps, settle }
}

const FACT = "The owner's daughter is called Lily, and she starts school in September."

describe.skipIf(!py)('shared memory between two machines (§7)', () => {
  it('a memory learned on either machine reaches the other', async () => {
    const { mac, vps, settle } = rig()
    mac.save("The bakery's new price list is valid from January.")
    vps.save('The mill in Rivertown delivers the flour.')
    await settle()
    expect(live(mac.home)).toEqual(["The bakery's new price list is valid from January.", 'The mill in Rivertown delivers the flour.'])
    expect(live(vps.home)).toEqual(live(mac.home))
    expect(mac.sync.status()).toBe('on')
  }, 60_000)

  it('the same fact learned on both while apart ends as one live row on both', async () => {
    const { mac, vps, settle } = rig()
    mac.setDown(true)
    mac.save(FACT)
    vps.save(FACT)
    expect((await mac.sync.pass()).queued).toBe(true)
    await vps.sync.pass()
    mac.setDown(false)
    await settle()
    expect(live(mac.home)).toEqual([FACT])
    expect(live(vps.home)).toEqual([FACT])
    expect(rows(mac.home)[0].uid).toBe(rows(vps.home)[0].uid)
  }, 60_000)

  it('an offline Mac keeps remembering and catches up; a retraction wins over a later edit', async () => {
    const { mac, vps, settle } = rig()
    mac.save('Peter has the key of the storeroom.')
    await settle()
    mac.setDown(true)
    store(mac.home, 's.retract(1, "default")')
    mac.save('The code of the office is 4412.')
    await mac.sync.pass()
    // Times are whole seconds and a tie keeps the larger text (sync.py), so the edit's text sorts after the first one.
    store(vps.home, 's.update(1, content="Zachary has the key of the storeroom.")')
    await vps.sync.pass()
    expect(live(vps.home)).toEqual(['Zachary has the key of the storeroom.'])
    mac.setDown(false)
    await settle()
    for (const m of [mac, vps]) {
      expect(live(m.home)).toEqual(['The code of the office is 4412.'])
      expect(rows(m.home, 'retracted_at IS NOT NULL').map((r) => r.content)).toEqual(['Zachary has the key of the storeroom.'])
    }
  }, 60_000)

  it('rows for a bot that is not here yet wait until it is', async () => {
    const { mac, vps, settle } = rig()
    fs.mkdirSync(mac.bot('researcher'), { recursive: true })
    mac.save('The research bot watches the grants.', 'researcher')
    await settle()
    expect(fs.existsSync(join(vps.syncDir, 'mem-pending', 'researcher.jsonl'))).toBe(true)
    fs.mkdirSync(vps.bot('researcher'), { recursive: true })
    await vps.sync.pass()
    expect(live(vps.bot('researcher'))).toEqual(['The research bot watches the grants.'])
    expect(fs.existsSync(join(vps.syncDir, 'mem-pending', 'researcher.jsonl'))).toBe(false)
  }, 60_000)

  it('MEMORY.md and USER.md are merged entry by entry (§7.3)', async () => {
    const { mac, vps, settle } = rig()
    mac.memFile('MEMORY.md', ['First', 'Second', 'Third'].join(ENTRY_DELIMITER))
    await settle()
    expect(memEntries(vps.readMemFile('MEMORY.md'))).toEqual(['First', 'Second', 'Third'])
    // Apart: the Mac adds one, the VPS removes one and adds another.
    mac.setDown(true)
    mac.memFile('MEMORY.md', ['First', 'Second', 'Third', 'Mac new'].join(ENTRY_DELIMITER))
    await mac.sync.pass()
    vps.memFile('MEMORY.md', ['First', 'Third', 'VPS new'].join(ENTRY_DELIMITER))
    vps.memFile('USER.md', 'The owner is Oscar.')
    await vps.sync.pass()
    mac.setDown(false)
    await settle()
    for (const m of [mac, vps]) {
      expect(memEntries(m.readMemFile('MEMORY.md')).sort()).toEqual(['First', 'Mac new', 'Third', 'VPS new'])
      expect(m.readMemFile('USER.md')).toBe('The owner is Oscar.')
    }
  }, 60_000)

  it('§7.5: another memory on one machine stops the rows, not the memory files; a match exchanges them again', async () => {
    const { mac, vps, settle } = rig()
    vps.setBackend('none')
    await vps.sync.pass()
    mac.save('stays on the Mac until the VPS uses another memory')
    mac.memFile('USER.md', 'The owner is Oscar.')
    await settle()
    expect(mac.sync.status()).toBe('differs')
    expect(mac.events).toEqual([true])
    expect(fs.existsSync(join(vps.home, 'nisso_memory', 'memory.db'))).toBe(false)
    expect(vps.readMemFile('USER.md')).toBe('The owner is Oscar.')
    vps.setBackend('nisso')
    await settle()
    expect(mac.events).toEqual([true, false])
    expect(live(vps.home)).toEqual(['stays on the Mac until the VPS uses another memory'])
  }, 60_000)

  it('a rebuilt hub (another instance) gets everything again', async () => {
    const { mac, vps, settle } = rig()
    mac.save('The first fact on the old hub.')
    await settle()
    const st = readMemoryState(mac.syncDir)
    fs.writeFileSync(join(mac.syncDir, 'memory-state.json'), JSON.stringify({ ...st, instance: 'old-hub', seq: 999 }))
    await mac.sync.pass()
    expect(readMemoryState(mac.syncDir).instance).not.toBe('old-hub')
    expect(readMemoryState(mac.syncDir).bots.default.sent).toBeGreaterThan(0)
    await settle()
    expect(live(vps.home)).toEqual(['The first fact on the old hub.'])
  }, 60_000)

  it('§7.2: the Mac leaves the daily jobs to the VPS while it answers', async () => {
    const { mac, vps, settle } = rig()
    mac.save('Something.')
    vps.save('Something else.')
    await settle()
    const off = (home: string) => {
      const db = new DatabaseSync(join(home, 'nisso_memory', 'memory.db'), { readOnly: true })
      try {
        return (db.prepare("SELECT value FROM meta WHERE key = 'daily_off_until'").get() as { value: string } | undefined)?.value ?? null
      } finally {
        db.close()
      }
    }
    expect(Number(off(mac.home))).toBeGreaterThan(Date.now() / 1000 + 23 * 3600)
    expect(off(vps.home)).toBeNull()
  }, 60_000)
})

describe('memory merge rules (mirror of the plugin)', () => {
  const row = (o: Partial<MemoryRow>): MemoryRow => ({
    t: 'memory',
    uid: 'a'.repeat(32),
    origin: MAC,
    agent_id: 'default',
    content: 'x',
    tier: 'warm',
    keywords: null,
    source: 'agent',
    author: null,
    created_at: 100,
    updated_at: null,
    retracted_at: null,
    supersedes: [],
    embedding: null,
    embedding_model: null,
    log_uid: null,
    ...o
  })

  it('a later edit wins, a tie keeps the larger text, the same row changes nothing', () => {
    expect(mergeMemory(row({}), row({ content: 'y', updated_at: 200 }))?.content).toBe('y')
    expect(mergeMemory(row({ content: 'y', updated_at: 200 }), row({ content: 'z', updated_at: 150 }))).toBeNull()
    expect(mergeMemory(row({ content: 'a' }), row({ content: 'á' }))?.content).toBe('á')
    expect(mergeMemory(row({}), row({}))).toBeNull()
  })

  it('a retraction is never cleared; a vector fills only a missing one for the same text', () => {
    const r = mergeMemory(row({ retracted_at: 300 }), row({ content: 'new', updated_at: 400 }))
    expect(r?.retracted_at).toBe(300)
    expect(mergeMemory(row({}), row({ retracted_at: 5 }))?.retracted_at).toBe(5)
    expect(mergeMemory(row({}), row({ embedding: 'AQ==', embedding_model: 'm' }))?.embedding).toBe('AQ==')
    expect(mergeMemory(row({ embedding: 'Ag==', embedding_model: 'n' }), row({ embedding: 'AQ==', embedding_model: 'm' }))).toBeNull()
  })

  it('three-way merge of memory files', () => {
    const j = (...e: string[]) => e.join(ENTRY_DELIMITER)
    expect(mergeMemFile(j('a', 'b'), j('a', 'b', 'c'), j('b', 'd'))).toBe(j('b', 'd', 'c'))
    expect(mergeMemFile('', j('a'), j('a', 'b'))).toBe(j('a', 'b'))
    expect(mergeMemFile(j('a'), j('a2'), j('a'))).toBe(j('a2'))
  })
})

describe('memory routes over HTTP', () => {
  it('push, changes, files and the backends go through the hub with the sync token', async () => {
    const hubDir = tmp('hubdata-')
    const secrets = newPairSecrets()
    writeHubPair(hubDir, fileSecretBox(join(hubDir, 'secret.key')), { macId: MAC, ...secrets })
    const s: HubStore = openHubStore(hubDir)
    const mem: MemStore = openMemStore(hubDir)
    stores.push(s, mem)
    const V = { protocol: SYNC_PROTOCOL, app: '1.0.0', core: 'core-4' }
    const hub = createHub({ dataDir: hubDir, self: VPS, store: s, local: {} as LocalGateway, version: () => V, log: () => undefined, mem })
    const server = http.createServer((req, res) => void hub.handle(req, res, (req.url ?? '').split('?')[0]))
    servers.push(server)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as { port: number }).port
    const client = hubClient({ pair: { ...secrets, hubUrl: `http://127.0.0.1:${port}`, hubId: VPS }, self: MAC, version: () => V })
    const item = { t: 'log' as const, uid: 'b'.repeat(32), origin: MAC, agent_id: 'default', date: '2026-12-10', content: 'Log.', kind: 'entry' as const, created_at: 1, author: null }
    expect((await client.memPush('default', [item], 'nisso')).seq).toBe(1)
    expect(await client.memFile('default', 'MEMORY.md', 'First', 0)).toEqual({ ok: true, rev: 1 })
    expect(await client.memFile('default', 'MEMORY.md', 'Else', 0)).toEqual({ ok: false, rev: 1, text: 'First' })
    const r = await client.memChanges(0, 'nisso')
    expect(r.entries.map((e) => e.seq)).toEqual([1, 2])
    expect(r.entries[0].item).toMatchObject({ uid: item.uid, content: 'Log.' })
    expect(r.backends).toEqual({ [MAC]: 'nisso' })
    expect(r.instance).toBe(mem.instance())
    await expect(client.memPush('../x', [item], 'nisso')).rejects.toBeInstanceOf(HubUnreachable)
  })
})
