// Test support for the move: a simulated built-in engine over a temp userData (no engine, no pg0, no network).
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { builtinLayout, type BuiltinLayout } from '../../main/engine/paths'
import { defaultEngineState, writeEngineState } from '../../main/engine/state'
import type { Engine } from '../../main/engine/types'
import type { Manifest } from './manifest'
import type { PgTools } from './pg'

export interface FakeEngine extends Engine {
  calls: string[]
  /** Every start's options, in order. */
  starts: { gateway?: boolean; hindsight?: boolean }[]
  running(): boolean
}

/** A built-in-shaped engine whose `backup`/`import` are tar over its home, recording every call. */
export function fakeBuiltinEngine(userData: string, o: { home?: string; mode?: 'builtin' | 'external' } = {}): FakeEngine {
  const layout = builtinLayout(userData)
  const home = o.home ?? layout.home
  const calls: string[] = []
  const starts: { gateway?: boolean; hindsight?: boolean }[] = []
  let running = false
  return {
    calls,
    starts,
    running: () => running,
    mode: o.mode ?? 'builtin',
    owned: true,
    home: () => home,
    profileDir: (p) => join(home, 'profiles', p),
    baseUrl: async () => 'http://127.0.0.1:9',
    hindsight: async () => ({ apiUrl: 'http://127.0.0.1:9', bankId: null }),
    status: () => (running ? 'running' : 'stopped'),
    statusDetail: () => null,
    on: () => () => undefined,
    start: async (opts) => {
      starts.push({ ...(opts ?? {}) })
      calls.push(opts?.gateway === false ? 'start no-gateway' : 'start')
      running = true
    },
    stop: async () => {
      calls.push('stop')
      running = false
    },
    restartBackend: async () => undefined,
    version: async () => ({}) as never,
    cli: async (args, opts) => {
      calls.push(`cli ${args.join(' ')} @${opts?.cwd ?? ''}`)
      if (args[0] === 'backup') execFileSync('tar', ['-cf', args[2], '-C', home, '.'])
      if (args[0] === 'import') {
        fs.mkdirSync(home, { recursive: true })
        execFileSync('tar', ['-xf', args[2], '-C', home])
      }
      return { code: 0, stdout: '', stderr: '' }
    }
  }
}

/** pg_dump / pg_restore as a copy of `<pg0>/data.json`. */
export function fakePg(layout: BuiltinLayout): PgTools & { calls: string[] } {
  const calls: string[] = []
  const data = join(layout.hindsightPg0, 'data.json')
  return {
    calls,
    dump: async (o) => {
      calls.push(`dump ${o.port} ${o.db}`)
      fs.copyFileSync(data, o.out)
    },
    restore: async (o) => {
      calls.push(`restore ${o.port} ${o.db}`)
      fs.mkdirSync(layout.hindsightPg0, { recursive: true })
      fs.copyFileSync(o.file, data)
    }
  }
}

/** Counts the simulated engine the way countAll would: home tree, memories in pg0, inbox in the brain files. */
export function fakeCounters(userData: string): () => Promise<Manifest['counts']> {
  const layout = builtinLayout(userData)
  return async () => {
    const skills = (dir: string): number => {
      if (!fs.existsSync(dir)) return 0
      let n = 0
      for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) if (e.isFile() && e.name === 'SKILL.md') n++
      return n
    }
    const profilesDir = join(layout.home, 'profiles')
    const read = (f: string, fb: unknown) => {
      try {
        return JSON.parse(fs.readFileSync(f, 'utf8'))
      } catch {
        return fb
      }
    }
    const memories = read(join(layout.hindsightPg0, 'data.json'), { banks: {} }) as { banks: Record<string, number> }
    const counts: Manifest['counts'] = {
      profiles: 1 + (fs.existsSync(profilesDir) ? fs.readdirSync(profilesDir).length : 0),
      skills: skills(layout.home),
      inboxItems: ((read(join(userData, 'state.json'), {}) as { items?: unknown[] }).items ?? []).length
    }
    for (const [bank, n] of Object.entries(memories.banks)) counts[`memories:${bank}`] = n
    return counts
  }
}

/** A built-in userData with an engine home, pg0 data, brain files and an active pack. */
export function seedUserData(userData: string, o: { packId?: string } = {}): void {
  const layout = builtinLayout(userData)
  const w = (p: string, text: string) => {
    fs.mkdirSync(join(p, '..'), { recursive: true })
    fs.writeFileSync(p, text)
  }
  w(join(layout.home, 'config.yaml'), 'model: x\n')
  w(join(layout.home, 'skills', 'a', 'SKILL.md'), '# a')
  w(join(layout.home, 'skills', 'b', 'SKILL.md'), '# b')
  w(join(layout.home, 'profiles', 'nim', 'skills', 'c', 'SKILL.md'), '# c')
  w(join(layout.home, 'sessions', 's1.json'), '{}')
  w(join(layout.hindsightPg0, 'data.json'), JSON.stringify({ banks: { 'nisso-default': 12, 'nisso-nim': 3 } }))
  w(join(userData, 'prefs.json'), JSON.stringify({ language: 'hu', engine: { mode: 'builtin', memory: true } }))
  w(join(userData, 'state.json'), JSON.stringify({ items: [{ key: 'a' }, { key: 'b' }] }))
  w(join(userData, 'mcp.json'), JSON.stringify({ port: 9131, secret: 's' }))
  w(join(userData, 'doc-history', 'd1', 'v1.md'), 'v1')
  w(join(userData, 'tokens.bin'), 'sealed-local')
  writeEngineState(layout, { ...defaultEngineState(), core: { ...defaultEngineState().core, active: o.packId ?? 'core-1.0.0' }, memory: { active: 'memory-1.0.0' } })
}
