// @vitest-environment node
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HubUnreachable } from './client'
import { configSync, LOOP_LIMIT, readConfigState, sweepTrash, type ConfigHub, type ConfigLocal } from './config-sync'
import { openDocStore, wireDoc, type DocStore } from './doc-store'
import { looksMacOnly, sharedConfigDoc, writtenConfig } from './docs'
import { PREDECESSOR_APP_MCP } from '../../shared/legacy-names'
import { parse } from 'yaml'

const APP = PREDECESSOR_APP_MCP

const MAC = 'mac-1'
const VPS = 'vps-1'
const dirs: string[] = []
const stores: DocStore[] = []
afterEach(() => {
  for (const s of stores.splice(0)) s.close()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const tmp = (p: string) => {
  const d = fs.mkdtempSync(join(os.tmpdir(), p))
  dirs.push(d)
  return d
}

/** Two machines (temp homes) and the hub's doc store in process; `down` makes the hub unreachable for one side. */
function rig() {
  const store = openDocStore(tmp('hub-'))
  stores.push(store)
  const key = randomBytes(32)
  let clock = 1_000_000
  const tick = () => (clock += 1000)
  const machine = (self: string, isVps: boolean) => {
    const home = tmp(`${self}-home-`)
    fs.mkdirSync(join(home, 'profiles'), { recursive: true })
    const syncDir = tmp(`${self}-sync-`)
    const created: string[] = []
    const renamedTo: string[] = []
    let down = false
    const hub: ConfigHub = {
      push: async (at, files, ops) => {
        if (down) throw new HubUnreachable('down')
        return store.push(self, at, files, ops)
      },
      changes: async (since) => {
        if (down) throw new HubUnreachable('down')
        return store.changes(since)
      },
      doc: async (path) => wireDoc(store.doc(path)),
      mcpPlaces: async () => {
        if (down) throw new HubUnreachable('down')
        return store.mcpPlaces()
      },
      now: tick
    }
    const local: ConfigLocal = {
      home: () => home,
      profiles: () => ['default', ...fs.readdirSync(join(home, 'profiles')).filter((n) => !n.startsWith('.')).sort()],
      createProfile: async (name) => {
        created.push(name)
        fs.mkdirSync(join(home, 'profiles', name), { recursive: true })
      },
      renameProfile: async (from, to) => {
        renamedTo.push(to)
        fs.renameSync(join(home, 'profiles', from), join(home, 'profiles', to))
      }
    }
    const owned = new Set<string>()
    const here = new Set<string>()
    const events: { conflicts: { path: string; kept: string; lost: string }[]; loops: string[]; deleted: string[] } = { conflicts: [], loops: [], deleted: [] }
    const make = (k: Buffer) => configSync({
      syncDir,
      self,
      isVps,
      key: k,
      hub,
      local,
      isOwned: (bot, platform) => owned.has(`${bot}/${platform}`),
      runsHere: (bot, platform) => here.has(`${bot}/${platform}`),
      now: () => clock,
      events: { conflict: (c) => events.conflicts.push(c), loop: (p) => events.loops.push(p), botDeleted: (p) => events.deleted.push(p) }
    })
    const bot = (name: string) => (name === 'default' ? home : join(home, 'profiles', name))
    const write = (name: string, rel: string, text: string) => {
      fs.mkdirSync(join(bot(name), rel, '..'), { recursive: true })
      fs.writeFileSync(join(bot(name), rel), text)
    }
    const read = (name: string, rel: string) => {
      try {
        return fs.readFileSync(join(bot(name), rel), 'utf8')
      } catch {
        return null
      }
    }
    const m = { home, syncDir, sync: make(key), rekey: (k: Buffer) => void (m.sync = make(k)), created, renamedTo, owned, here, events, write, read, bot, setDown: (v: boolean) => (down = v) }
    return m
  }
  return { store, mac: machine(MAC, false), vps: machine(VPS, true), tick }
}

describe('config sync between two machines (spec 2026-12-12 §5)', () => {
  it('a new skill and a SOUL edit travel both ways; a new bot is created on the other side', async () => {
    const r = rig()
    r.mac.write('default', 'SOUL.md', 'I help Anna.')
    r.mac.write('default', 'skills/notes/SKILL.md', '# notes')
    await r.mac.sync.pass()
    await r.vps.sync.pass()
    expect(r.vps.read('default', 'SOUL.md')).toBe('I help Anna.')
    expect(r.vps.read('default', 'skills/notes/SKILL.md')).toBe('# notes')
    r.vps.write('default', 'SOUL.md', 'I help Anna and Bob.')
    fs.mkdirSync(join(r.vps.home, 'profiles', 'finder'))
    r.vps.write('finder', 'SOUL.md', 'researcher')
    fs.writeFileSync(join(r.vps.home, '.skills_prompt_snapshot.json'), '{}')
    fs.writeFileSync(join(r.mac.home, '.skills_prompt_snapshot.json'), '{}')
    await r.vps.sync.pass()
    await r.mac.sync.pass()
    expect(r.mac.read('default', 'SOUL.md')).toBe('I help Anna and Bob.')
    expect(r.mac.created).toEqual(['finder'])
    expect(r.mac.read('finder', 'SOUL.md')).toBe('researcher')
    // a pass with nothing new pushes nothing (no echo of what was just written)
    expect((await r.mac.sync.pass()).pushed).toBe(0)
    expect((await r.vps.sync.pass()).pushed).toBe(0)
  })

  it('a replaced sync key (spec https pairing D26): both machines seal their secrets again, nothing is lost', async () => {
    const r = rig()
    r.mac.write('default', '.env', 'A=mac-value\n')
    await r.mac.sync.pass()
    await r.vps.sync.pass()
    // Saved on the VPS and pushed under the old key, not seen by the Mac yet.
    r.vps.write('default', '.env', `${r.vps.read('default', '.env')}B=vps-value\n`)
    await r.vps.sync.pass()
    const k = randomBytes(32)
    r.mac.rekey(k)
    r.vps.rekey(k)
    for (let i = 0; i < 3; i++) {
      await r.mac.sync.pass().catch(() => undefined)
      r.tick()
      await r.vps.sync.pass().catch(() => undefined)
      r.tick()
    }
    await r.mac.sync.pass()
    await r.vps.sync.pass()
    for (const m of [r.mac, r.vps]) {
      expect(m.read('default', '.env')).toContain('A=mac-value')
      expect(m.read('default', '.env')).toContain('B=vps-value')
      expect(m.events.conflicts).toEqual([])
    }
    expect((await r.mac.sync.pass()).pushed).toBe(0)
  })

  it('a file deleted on one machine and edited later on the other comes back, and the deletion is the one that lost', async () => {
    const r = rig()
    r.mac.write('default', 'skills/notes/SKILL.md', 'v1')
    await r.mac.sync.pass()
    await r.vps.sync.pass()
    fs.rmSync(join(r.mac.home, 'skills'), { recursive: true })
    await r.mac.sync.pass()
    r.vps.write('default', 'skills/notes/SKILL.md', 'v2')
    await r.vps.sync.pass()
    await r.mac.sync.pass()
    expect(r.mac.read('default', 'skills/notes/SKILL.md')).toBe('v2')
    expect(r.store.conflictsSince(0)).toMatchObject([{ kept: VPS, lost: MAC }])
  })

  it('a deleted skill file is deleted on the other side; the skills cache is dropped there', async () => {
    const r = rig()
    r.mac.write('default', 'skills/a/SKILL.md', 'a')
    await r.mac.sync.pass()
    await r.vps.sync.pass()
    fs.writeFileSync(join(r.vps.home, '.skills_prompt_snapshot.json'), '{}')
    fs.rmSync(join(r.mac.bot('default'), 'skills/a/SKILL.md'))
    await r.mac.sync.pass()
    await r.vps.sync.pass()
    expect(r.vps.read('default', 'skills/a/SKILL.md')).toBeNull()
    expect(fs.existsSync(join(r.vps.home, '.skills_prompt_snapshot.json'))).toBe(false)
  })

  it('config.yaml: the overlay stays local (app MCP entry, gateway switch, cwd), the rest travels', async () => {
    const r = rig()
    r.mac.write('default', 'config.yaml', `model: a\nterminal:\n  cwd: /Users/anna\nplatforms:\n  telegram:\n    enabled: true\nmcp_servers:\n  ${APP}:\n    url: http://127.0.0.1:1/mac-secret\n`)
    r.vps.write('default', 'config.yaml', `model: a\nterminal:\n  cwd: /home/hermesapp\nplatforms:\n  telegram:\n    enabled: false\nmcp_servers:\n  ${APP}:\n    url: http://127.0.0.1:2/vps-secret\n`)
    await r.vps.sync.pass()
    await r.mac.sync.pass()
    r.mac.write('default', 'config.yaml', (r.mac.read('default', 'config.yaml') as string).replace('model: a', 'model: b'))
    await r.mac.sync.pass()
    await r.vps.sync.pass()
    const v = r.vps.read('default', 'config.yaml') as string
    expect(v).toContain('model: b')
    expect(v).toContain('vps-secret')
    expect(v).not.toContain('mac-secret')
    expect(v).toContain('cwd: /home/hermesapp')
    expect(parse(v).platforms.telegram.enabled).toBe(false)
    expect(r.store.doc('bot/default/config.yaml')?.content.toString()).not.toContain('secret')
  })

  it('.env: sealed per key on the hub; engine settings stay local; a key changed on each side is no conflict', async () => {
    const r = rig()
    r.mac.write('default', '.env', 'OPENAI_API_KEY=sk-mac\nHERMES_HOME=/mac\n')
    await r.mac.sync.pass()
    await r.vps.sync.pass()
    expect(r.vps.read('default', '.env')).toBe('OPENAI_API_KEY=sk-mac\n')
    expect(r.store.doc('bot/default/env')?.content.toString()).not.toContain('sk-mac')
    r.mac.write('default', '.env', 'OPENAI_API_KEY=sk-mac\nTELEGRAM_BOT_TOKEN=t1\nHERMES_HOME=/mac\n')
    r.vps.write('default', '.env', 'OPENAI_API_KEY=sk-new\nHERMES_HOME=/vps\n')
    await r.mac.sync.pass()
    await r.vps.sync.pass()
    await r.mac.sync.pass()
    expect(r.mac.read('default', '.env')).toBe('OPENAI_API_KEY=sk-new\nTELEGRAM_BOT_TOKEN=t1\nHERMES_HOME=/mac\n')
    expect(r.vps.read('default', '.env')).toBe('OPENAI_API_KEY=sk-new\nHERMES_HOME=/vps\nTELEGRAM_BOT_TOKEN=t1\n')
    expect([...r.mac.events.conflicts, ...r.vps.events.conflicts]).toEqual([])
  })

  it('a messaging platform that is switched off here and runs nowhere: its token waits, or the other machine would start it', async () => {
    const r = rig()
    r.mac.write('default', 'config.yaml', 'platforms:\n  telegram:\n    enabled: false\n')
    r.mac.write('default', '.env', 'OPENAI_API_KEY=sk-mac\nTELEGRAM_BOT_TOKEN=t1\nTELEGRAM_ALLOWED_USERS=7\n')
    await r.mac.sync.pass()
    await r.vps.sync.pass()
    expect(r.vps.read('default', '.env')).toBe('OPENAI_API_KEY=sk-mac\n')
    expect(Object.keys(JSON.parse(r.store.doc('bot/default/env')!.content.toString()) as object)).toEqual(['OPENAI_API_KEY'])
    // What comes from there does not take it away here, and it is still not sent.
    r.vps.write('default', '.env', 'OPENAI_API_KEY=sk-new\n')
    await r.vps.sync.pass()
    for (let i = 0; i < 2; i++) await r.mac.sync.pass()
    expect(r.mac.read('default', '.env')).toBe('OPENAI_API_KEY=sk-new\nTELEGRAM_BOT_TOKEN=t1\nTELEGRAM_ALLOWED_USERS=7\n')
    expect(Object.keys(JSON.parse(r.store.doc('bot/default/env')!.content.toString()) as object)).toEqual(['OPENAI_API_KEY'])
    // It goes once a machine owns the platform, also while it is off here; then the other one has nothing to claim.
    r.mac.owned.add('default/telegram')
    await r.mac.sync.pass()
    await r.vps.sync.pass()
    expect(r.vps.read('default', '.env')).toContain('TELEGRAM_BOT_TOKEN=t1')
    // Sent once, it is like any other key.
    r.mac.owned.clear()
    r.mac.write('default', '.env', 'OPENAI_API_KEY=sk-new\n')
    await r.mac.sync.pass()
    await r.vps.sync.pass()
    expect(r.vps.read('default', '.env')).toBe('OPENAI_API_KEY=sk-new\n')
  })

  describe('a token that waited while its platform was off never beats a newer one', () => {
    const OFF = 'platforms:\n  telegram:\n    enabled: false\n'
    const ON = OFF.replace('false', 'true')
    const token = (t: string) => `A=1\nTELEGRAM_BOT_TOKEN=${t}\n`
    type Rig = ReturnType<typeof rig>
    const settle = async (r: Rig, first: 'mac' | 'vps' = 'mac') => {
      for (let i = 0; i < 3; i++) for (const m of first === 'mac' ? [r.mac, r.vps] : [r.vps, r.mac]) await m.sync.pass()
    }
    /** The platform runs on `on` now; both machines know. */
    const runsOn = (r: Rig, on: 'mac' | 'vps') => {
      for (const m of [r.mac, r.vps]) m.owned.add('default/telegram')
      r[on].here.add('default/telegram')
      r[on].write('default', 'config.yaml', ON)
    }
    const both = (r: Rig) => [r.mac, r.vps].map((m) => m.read('default', '.env'))
    const bothHold = async (r: Rig, t: string) => {
      for (const m of [r.mac, r.vps]) {
        m.write('default', 'config.yaml', OFF)
        m.write('default', '.env', token(t))
      }
      await settle(r)
    }

    it.each(['mac', 'vps'] as const)('the VPS has the old one from the seed, the owner types a new one on the Mac and switches it on (%s first)', async (first) => {
      const r = rig()
      await bothHold(r, 'old')
      r.mac.write('default', '.env', token('new'))
      runsOn(r, 'mac')
      await settle(r, first)
      expect(both(r)).toEqual([token('new'), token('new')])
      expect([...r.mac.events.conflicts, ...r.vps.events.conflicts]).toEqual([])
    })

    it.each(['mac', 'vps'] as const)('typed long before it is switched on, which then happens on the other machine (%s first)', async (first) => {
      const r = rig()
      await bothHold(r, 'old')
      r.mac.write('default', '.env', token('new'))
      await settle(r)
      runsOn(r, 'vps')
      await settle(r, first)
      expect(both(r)).toEqual([token('new'), token('new')])
    })

    it.each(['mac', 'vps'] as const)('an old imported one waits on the Mac, a new bot is set up on the VPS (%s first)', async (first) => {
      const r = rig()
      r.mac.write('default', 'config.yaml', OFF)
      r.mac.write('default', '.env', token('old'))
      await settle(r)
      r.vps.write('default', '.env', token('new'))
      runsOn(r, 'vps')
      await settle(r, first)
      expect(both(r)).toEqual([token('new'), token('new')])
    })

    it.each(['mac', 'vps'] as const)('neither was changed: the machine that runs it has the right one (%s first)', async (first) => {
      const r = rig()
      for (const [m, t] of [[r.mac, 'imported'], [r.vps, 'stale']] as const) {
        m.write('default', 'config.yaml', OFF)
        m.write('default', '.env', token(t))
      }
      await settle(r)
      runsOn(r, 'mac')
      await settle(r, first)
      expect(both(r)).toEqual([token('imported'), token('imported')])
    })

    it.each(['mac', 'vps'] as const)('a state from before this was remembered (%s first)', async (first) => {
      const r = rig()
      await bothHold(r, 'old')
      r.mac.write('default', '.env', token('new'))
      await settle(r)
      const file = join(r.vps.syncDir, 'config-state.json')
      const state = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
      delete state.held
      fs.writeFileSync(file, JSON.stringify(state))
      runsOn(r, 'mac')
      await settle(r, first)
      expect(both(r)).toEqual([token('new'), token('new')])
    })

    it.each(['mac', 'vps'] as const)('a first one typed here while the platform is off is newer than the old one there (%s first)', async (first) => {
      const r = rig()
      r.mac.write('default', '.env', 'A=1\n')
      r.vps.write('default', '.env', token('old'))
      for (const m of [r.mac, r.vps]) m.write('default', 'config.yaml', OFF)
      await settle(r)
      r.mac.write('default', '.env', token('new'))
      await settle(r)
      runsOn(r, 'vps')
      await settle(r, first)
      expect(both(r)).toEqual([token('new'), token('new')])
    })

    it.each(['mac', 'vps'] as const)('another sync key does not make a waiting one new (%s first)', async (first) => {
      const r = rig()
      await bothHold(r, 'old')
      r.mac.write('default', '.env', token('new'))
      await settle(r)
      r.tick()
      const key = randomBytes(32)
      for (const m of [r.mac, r.vps]) m.rekey(key)
      await settle(r)
      runsOn(r, 'vps')
      await settle(r, first)
      expect(both(r)).toEqual([token('new'), token('new')])
    })

    it('a push that fails does not make it new', async () => {
      const r = rig()
      await bothHold(r, 'old')
      r.mac.write('default', '.env', token('new'))
      runsOn(r, 'mac')
      await r.mac.sync.pass()
      const push = r.store.push
      r.store.push = () => { throw new Error('disk') }
      await expect(r.vps.sync.pass()).rejects.toThrow('disk')
      r.store.push = push
      await settle(r, 'vps')
      expect(both(r)).toEqual([token('new'), token('new')])
    })

    it('one that was removed on the other machine before does not take away the one that is switched on', async () => {
      const r = rig()
      r.vps.write('default', '.env', token('x'))
      await settle(r)
      r.vps.write('default', '.env', 'A=1\n')
      await settle(r)
      r.mac.write('default', 'config.yaml', OFF)
      r.mac.write('default', '.env', token('imported'))
      await settle(r)
      runsOn(r, 'mac')
      await settle(r)
      expect(both(r)).toEqual([token('imported'), token('imported')])
    })
  })

  it('an MCP server that arrived switched off is off on the other machine too', async () => {
    const r = rig()
    r.mac.write('default', 'config.yaml', 'mcp_servers:\n  files:\n    command: npx\n    enabled: false\n')
    await r.mac.sync.pass()
    await r.vps.sync.pass()
    expect(parse(r.vps.read('default', 'config.yaml')!)).toEqual({ mcp_servers: { files: { command: 'npx', enabled: false } } })
  })

  it('a file saved on both sides: the later save wins, the other goes to history, both are told, restore works', async () => {
    const r = rig()
    r.mac.write('default', 'SOUL.md', 'v0')
    await r.mac.sync.pass()
    await r.vps.sync.pass()
    r.mac.setDown(true)
    r.mac.write('default', 'SOUL.md', 'mac edit (earlier)')
    await r.mac.sync.pass() // queued: the hub is away
    r.vps.write('default', 'SOUL.md', 'vps edit (later)')
    await r.vps.sync.pass()
    r.mac.setDown(false)
    await r.mac.sync.pass()
    await r.vps.sync.pass()
    expect(r.mac.read('default', 'SOUL.md')).toBe('vps edit (later)')
    expect(r.vps.read('default', 'SOUL.md')).toBe('vps edit (later)')
    expect(r.mac.events.conflicts).toEqual([{ profile: 'default', path: 'bot/default/SOUL.md', kept: VPS, lost: MAC }])
    expect(r.vps.events.conflicts).toEqual([{ profile: 'default', path: 'bot/default/SOUL.md', kept: VPS, lost: MAC }])
    const lost = r.store.history('bot/default/SOUL.md').find((h) => h.editedBy === MAC && h.rev < 0)!
    expect(lost).toBeTruthy()
    r.store.restore('bot/default/SOUL.md', lost.rev, MAC, r.tick())
    await r.vps.sync.pass()
    expect(r.vps.read('default', 'SOUL.md')).toBe('mac edit (earlier)')
  })

  it('offline: edits queue in the outbox and drain in order when the hub answers', async () => {
    const r = rig()
    r.mac.setDown(true)
    r.mac.write('default', 'SOUL.md', 'one')
    expect((await r.mac.sync.pass()).queued).toBe(true)
    r.mac.write('default', 'skills/x/SKILL.md', 'x')
    await r.mac.sync.pass()
    expect(fs.readdirSync(join(r.mac.syncDir, 'outbox'))).toHaveLength(2)
    r.mac.setDown(false)
    await r.mac.sync.pass()
    expect(fs.existsSync(join(r.mac.syncDir, 'outbox')) && fs.readdirSync(join(r.mac.syncDir, 'outbox')).length).toBe(0)
    await r.vps.sync.pass()
    expect(r.vps.read('default', 'SOUL.md')).toBe('one')
    expect(r.vps.read('default', 'skills/x/SKILL.md')).toBe('x')
  })

  it('a crash mid-apply: the journal is applied again at the next pass', async () => {
    const r = rig()
    r.mac.write('default', 'SOUL.md', 'soul')
    await r.mac.sync.pass()
    const { changes, seq } = r.store.changes(0)
    fs.writeFileSync(join(r.vps.syncDir, 'apply.json'), JSON.stringify({ seq, changes }))
    // the hub "loses" nothing; the VPS state says it already pulled up to seq but never wrote the file
    fs.writeFileSync(join(r.vps.syncDir, 'config-state.json'), JSON.stringify({ seq }))
    await r.vps.sync.pass()
    expect(r.vps.read('default', 'SOUL.md')).toBe('soul')
    expect(fs.existsSync(join(r.vps.syncDir, 'apply.json'))).toBe(false)
  })

  it('rename travels as one operation; delete moves the bot to the trash on the other side', async () => {
    const r = rig()
    fs.mkdirSync(join(r.mac.home, 'profiles', 'finder'))
    r.mac.write('finder', 'SOUL.md', 'k')
    await r.mac.sync.pass()
    await r.vps.sync.pass()
    fs.renameSync(join(r.mac.home, 'profiles', 'finder'), join(r.mac.home, 'profiles', 'researcher'))
    r.mac.sync.renamed('finder', 'researcher')
    await r.mac.sync.pass()
    await r.vps.sync.pass()
    expect(r.vps.renamedTo).toEqual(['researcher'])
    expect(r.vps.read('researcher', 'SOUL.md')).toBe('k')
    expect(r.store.doc('bot/finder/SOUL.md')).toBeNull()
    fs.rmSync(join(r.mac.home, 'profiles', 'researcher'), { recursive: true })
    await r.mac.sync.pass()
    await r.vps.sync.pass()
    expect(fs.existsSync(join(r.vps.home, 'profiles', 'researcher'))).toBe(false)
    expect(r.vps.events.deleted).toEqual(['researcher'])
    const trash = fs.readdirSync(join(r.vps.syncDir, 'trash'))
    expect(trash[0]).toMatch(/^researcher-\d+$/)
    expect(sweepTrash(r.vps.syncDir, Date.now() + 31 * 86_400_000 + 2_000_000)).toEqual(trash)
  })

  it('a writer that keeps rewriting one file is paused, with an event', async () => {
    const r = rig()
    for (let i = 0; i <= LOOP_LIMIT + 1; i++) {
      r.mac.write('default', 'SOUL.md', `v${i}`)
      await r.mac.sync.pass()
    }
    expect(r.mac.events.loops).toEqual(['bot/default/SOUL.md'])
    expect(readConfigState(r.mac.syncDir).paused['bot/default/SOUL.md']).toBeGreaterThan(0)
  })

  it('Mac-only MCP servers (§9): written enabled:false on the VPS only; the suggestion heuristic', async () => {
    const r = rig()
    r.mac.write('default', 'config.yaml', 'mcp_servers:\n  agenda:\n    command: /Users/anna/bin/cal\n    enabled: true\n  web:\n    url: https://example.com/mcp\n')
    r.store.setMcpPlace('default', 'agenda', MAC)
    await r.mac.sync.pass()
    await r.vps.sync.pass()
    const v = r.vps.read('default', 'config.yaml') as string
    expect(parse(v).mcp_servers.agenda).toEqual({ command: '/Users/anna/bin/cal', enabled: false })
    expect(r.mac.read('default', 'config.yaml')).toMatch(/enabled: true/)
    expect(looksMacOnly({ command: '/Users/anna/bin/cal' })).toBe(true)
    expect(looksMacOnly({ command: 'osascript', args: ['-e'] })).toBe(true)
    expect(looksMacOnly({ url: 'http://localhost:3000/mcp' })).toBe(true)
    expect(looksMacOnly({ url: 'https://example.com/mcp' })).toBe(false)
  })

  it('the overlay helpers keep comments and order', () => {
    const text = `# my bot\nmodel: a # the model\nmcp_servers:\n  ${APP}:\n    url: x\n`
    const shared = sharedConfigDoc(text)
    expect(shared).toBe('# my bot\nmodel: a # the model\nmcp_servers: {}\n')
    expect(writtenConfig(text, shared, { macOnly: new Set(), isVps: false })).toContain('# the model')
  })
})
