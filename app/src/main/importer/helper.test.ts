// @vitest-environment node
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImportSource } from '../../shared/importer'
import { decodeError, errorMessage } from '../../shared/i18n/errors'
import { isolateHome, snapshotTree, tempUserData } from '../engine/fixtures'
import { builtinLayout, type BuiltinLayout } from '../engine/paths'
import { defaultEngineState, writeEngineState } from '../engine/state'
import { createHelper, importerScriptDir } from './helper'

const REAL_SCRIPTS = resolve(__dirname, '../../../engine/importer')
const PYTHON = execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim()

let HOME: string
let layout: BuiltinLayout
let log: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  HOME = isolateHome()
  layout = builtinLayout(tempUserData())
  log = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllEnvs()
  log.mockRestore()
})

/** An active core pack whose Python is the system's. */
function installCore(): void {
  const dir = layout.runtime('e-core-1.0.0')
  fs.mkdirSync(join(dir, 'bin'), { recursive: true })
  fs.writeFileSync(join(dir, 'bin', 'python3'), `#!/bin/sh\nexec '${PYTHON}' "$@"\n`, { mode: 0o755 })
  fs.writeFileSync(join(dir, 'pack.json'), JSON.stringify({
    id: 'e-core-1.0.0', kind: 'core', hermes: { version: '1.0.0', commit: 'abc', entry: 'bin/hermes', python: 'bin/python3' },
    audit: { gatewayFleetIsolated: true }, updateMechanism: 'external'
  }))
  const s = defaultEngineState()
  s.core.active = 'e-core-1.0.0'
  writeEngineState(layout, s)
}

/** A helper script with this body; `seen(what)` leaves a file that the test can read. */
function script(body: string): string {
  const dir = join(HOME, 'scripts')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(join(dir, 'nisso_import.py'), `import json, os, subprocess, sys, time
def seen(name, what):
    with open(os.path.join(${JSON.stringify(HOME)}, name + ".tmp"), "w") as f: json.dump(what, f)
    os.rename(os.path.join(${JSON.stringify(HOME)}, name + ".tmp"), os.path.join(${JSON.stringify(HOME)}, name))
work = next((a[7:] for a in sys.argv if a.startswith("--work=")), None)
${body}
`)
  return dir
}
const seen = (name: string) => JSON.parse(fs.readFileSync(join(HOME, name), 'utf8'))
const source = (): ImportSource => ({ kind: 'hermes', path: join(HOME, '.hermes') })
const codeOf = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => decodeError(e)?.code ?? `raw: ${String(e)}`)
const leftovers = () => (fs.existsSync(layout.importDir) ? fs.readdirSync(layout.importDir) : [])
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const AGENT = {
  id: 'default', main: true, name: 'Main', description: 'd', has_soul: true, skills: [{ id: 'a/b', name: 'b', bundled: false }],
  mcp: [{ name: 'm', needs_keys: true, uses_source_path: false }], memories: { files: 2, nisso: 3 },
  sessions: { people: 4, automatic: 5, people_90d: 1 }, sessions_error: null, schedules: 6, tasks: 7, telegram: true, channels: ['discord'], problems: ['cron']
}
const answer = (a: object) => `print(json.dumps(json.loads(${JSON.stringify(JSON.stringify({ ok: true, ...a }))})))`

describe('the helper', () => {
  beforeEach(installCore)

  it('scan gives the agents at once, without asking any server', async () => {
    const fetchFn = vi.fn()
    const dir = script(answer({ agents: [AGENT, { ...AGENT, id: 'dev', main: false, sessions_error: 'newer_schema' }] }))
    const agents = await createHelper(layout, dir, { fetchFn }).scan(source())
    expect(agents[0]).toEqual({
      id: 'default', main: true, name: 'Main', description: 'd', hasSoul: true, skills: [{ id: 'a/b', name: 'b', bundled: false }],
      mcp: [{ name: 'm', needsKeys: true, usesSourcePath: false }], memories: { files: 2, nisso: 3 },
      sessions: { people: 4, automatic: 5, people90d: 1 }, sessionsError: null, schedules: 6, tasks: 7, telegram: true, channels: ['discord'],
      problems: ['cron'], hindsight: null
    })
    expect(agents[1].sessionsError).toBe('newerVersion')
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it("the helper's env has no HERMES_HOME of the user, nor any other of those settings, and a stand-in home", async () => {
    vi.stubEnv('HERMES_HOME', join(HOME, 'mine'))
    vi.stubEnv('HERMES_SERVE_TOKEN', 'mine')
    vi.stubEnv('PYTHONPATH', join(HOME, 'mine'))
    const dir = script(`seen("run", {"env": dict(os.environ), "isolated": sys.flags.isolated, "nobytecode": sys.dont_write_bytecode, "mode": oct(os.stat(work).st_mode & 0o777), "work": work})\n${answer({ agents: [] })}`)
    await createHelper(layout, dir).scan(source())
    const run = seen('run')
    expect(run.env).toMatchObject({ HERMES_HOME: layout.home, HOME: layout.homeShim })
    expect(JSON.stringify(run.env)).not.toContain('mine')
    expect(run).toMatchObject({ isolated: 1, nobytecode: true, mode: '0o700' })
    expect(run.work.startsWith(join(layout.importDir, 'work-'))).toBe(true)
    expect(fs.statSync(layout.importDir).mode & 0o777).toBe(0o700)
    expect(leftovers()).toEqual([])
  })

  it('stage and sessions pass the choice on and return what stayed behind', async () => {
    const dir = script(`seen(sys.argv[1], sys.argv[2:])
if sys.argv[1] == "stage": ${answer({ problems: ['env'], left_out: [{ skill: 's', path: 'x' }], not_brought: ['TOOLS.md'] })}
elif sys.argv[1] == "sessions": ${answer({ sessions: 1, messages: 2, failed: ['7'], sessions_error: 'unreadable' })}
else: ${answer({ ids: ['gone'] })}`)
    const h = createHelper(layout, dir)
    const out = join(layout.importDir, 'run-1', 'dev')
    expect(await h.stage(source(), '-dev', out, true)).toEqual({ problems: ['env'], leftOut: [{ skill: 's', path: 'x' }], notBrought: ['TOOLS.md'] })
    expect(seen('stage')).toEqual(['--kind=hermes', `--source=${source().path}`, '--agent=-dev', `--out=${out}`, '--with-keys', `--parent=${process.pid}`])
    await h.stage(source(), 'dev', out, false)
    expect(seen('stage')).not.toContain('--with-keys')

    expect(await h.sessions(source(), 'dev', `${out}.jsonl`, { since: 12.5, automatic: true })).toEqual({ count: 1, failed: ['7'], error: 'unreadable' })
    expect(seen('sessions')).toEqual(expect.arrayContaining([`--out=${out}.jsonl`, '--since=12.5', '--automatic']))
    await h.sessions(source(), 'dev', `${out}.jsonl`, { since: null, automatic: false })
    expect(seen('sessions').join(' ')).not.toMatch(/--since|--automatic/)

    expect(await h.retired(join(layout.home, 'state.db'))).toEqual(['gone'])
  })

  it('tasks go right into the home of the engine, and into no other', async () => {
    const report = { tasks: 5, existing: 1, paused: 2, unassigned: 1, unreadable: ['Shop'], archived: [] }
    const dir = script(`seen("tasks", sys.argv[2:])\n${answer({ ...report, models_cleared: 3, lost_files: 4 })}`)
    expect(await createHelper(layout, dir).tasks(source(), { dev: 'dev-nisso' })).toEqual({ ...report, modelsCleared: 3, lostFiles: 4 })
    expect(seen('tasks')).toEqual(expect.arrayContaining(['--kind=hermes', `--source=${source().path}`, `--home=${layout.home}`, '--bots={"dev":"dev-nisso"}']))
  })

  it('nothing is written outside the import folder of the engine root', async () => {
    const h = createHelper(layout, script(`seen("ran", 1)\n${answer({})}`))
    for (const out of [join(HOME, 'elsewhere'), layout.home, join(layout.home, 'profiles', 'x'), layout.importDir, join(layout.importDir, '..', 'home')]) {
      expect(await codeOf(h.stage(source(), 'dev', out, false)), out).toBe('engine.pathOutside')
      expect(await codeOf(h.sessions(source(), 'dev', out, { since: null, automatic: false })), out).toBe('engine.pathOutside')
    }
    expect(await codeOf(h.sessions(source(), 'dev', join(HOME, 'x.jsonl'), { since: null, automatic: false }))).toBe('engine.pathOutside')
    expect(fs.existsSync(join(HOME, 'ran'))).toBe(false)
  })

  it.each([
    ['no_source', 'importer.noSource'], ['no_agent', 'importer.noAgent'], ['newer_schema', 'importer.newerVersion'], ['unreadable', 'importer.unreadable'],
    ['engine', 'importer.engineMissing'], ['bad_path', 'importer.failed'], ['failed', 'importer.failed'], ['toString', 'importer.failed']
  ])('a helper failure becomes a LocalizedError without the raw text: %s', async (code, localized) => {
    const dir = script(`open(os.path.join(work, "copy.db"), "w").close()
sys.stderr.write("sk-secret /Users/me\\nnisso_import: OSError at engine_source.py:12\\n")
print(json.dumps({"ok": False, "error": "${code}"}))
sys.exit(1)`)
    const e = await createHelper(layout, dir).scan(source()).catch((x: unknown) => x)
    expect(decodeError(e)).toEqual({ code: localized, params: {} })
    expect(errorMessage(e)).not.toMatch(/importer\.|⟦/)
    const logged = JSON.stringify(log.mock.calls)
    expect(logged).toContain('OSError at engine_source.py:12')
    expect(logged).not.toMatch(/sk-secret|\/Users/)
    expect(leftovers()).toEqual([])
  })

  it.each([
    ['a crash', 'raise ValueError("sk-secret")'],
    ['no JSON', 'print("sk-secret")'],
    ['an answer of another shape', 'print(json.dumps({"ok": True, "agents": [{"id": "sk-secret"}]}))']
  ])('%s is one plain failure', async (_name, body) => {
    expect(await codeOf(createHelper(layout, script(body)).scan(source()))).toBe('importer.failed')
    expect(JSON.stringify(log.mock.calls)).not.toContain('sk-secret')
  })

  it('a long answer is not cut', async () => {
    const dir = script('print(json.dumps({"ok": True, "sessions": 0, "failed": ["x" * 100] * 50000}))')
    expect((await createHelper(layout, dir).sessions(source(), 'dev', join(layout.importDir, 'o'), { since: null, automatic: false })).failed).toHaveLength(50_000)
  })

  const HANGS = `child = subprocess.Popen(["/bin/sleep", "60"])
seen("pids", [os.getpid(), child.pid])
time.sleep(60)`

  it('an abort ends the helper and what it started', async () => {
    const stop = new AbortController()
    const run = codeOf(createHelper(layout, script(HANGS)).scan(source(), stop.signal))
    await vi.waitFor(() => expect(fs.existsSync(join(HOME, 'pids'))).toBe(true), 10_000)
    stop.abort()
    expect(await run).toBe('importer.cancelled')
    await vi.waitFor(() => expect(seen('pids').filter(alive)).toEqual([]), 5_000)
    expect(leftovers()).toEqual([])
    fs.rmSync(join(HOME, 'pids'))
    expect(await codeOf(createHelper(layout, script(HANGS)).scan(source(), stop.signal))).toBe('importer.cancelled')
    expect(fs.existsSync(join(HOME, 'pids'))).toBe(false)
  })

  it('so does a timeout', async () => {
    expect(await codeOf(createHelper(layout, script(HANGS), { timeoutMs: 1_500 }).scan(source()))).toBe('importer.timeout')
    await vi.waitFor(() => expect((fs.existsSync(join(HOME, 'pids')) ? seen('pids') : []).filter(alive)).toEqual([]), 5_000)
    expect(leftovers()).toEqual([])
  })

  it("the app's exit ends it too, and a finished run leaves no listener", async () => {
    const before = process.listeners('exit')
    const run = codeOf(createHelper(layout, script(HANGS)).scan(source()))
    await vi.waitFor(() => expect(fs.existsSync(join(HOME, 'pids'))).toBe(true), 10_000)
    const [onExit] = process.listeners('exit').filter((l) => !before.includes(l))
    onExit(0)
    expect(leftovers()).toEqual([])
    expect(await run).toBe('importer.failed')
    expect(process.listeners('exit')).toEqual(before)
  })

  it.each([0o755, 0o600])('an interpreter that cannot start is a missing engine (mode %o)', async (mode) => {
    const python = join(layout.runtime('e-core-1.0.0'), 'bin', 'python3')
    fs.writeFileSync(python, '')
    fs.chmodSync(python, mode)
    expect(await codeOf(createHelper(layout, script('')).scan(source()))).toBe('importer.engineMissing')
    expect(leftovers()).toEqual([])
  })

  it('the real script end to end: a small OpenClaw, a folder that is gone, no database', async () => {
    const h = createHelper(layout, REAL_SCRIPTS)
    const claw: ImportSource = { kind: 'openclaw', path: join(HOME, '.openclaw') }
    fs.mkdirSync(join(claw.path, 'workspace'), { recursive: true })
    fs.writeFileSync(join(claw.path, 'openclaw.json'), '{}')
    fs.writeFileSync(join(claw.path, 'workspace', 'SOUL.md'), 'Be kind.')
    fs.writeFileSync(join(claw.path, 'workspace', 'TOOLS.md'), 'Notes.')
    const before = snapshotTree(claw.path)
    expect(await h.scan(claw)).toMatchObject([{ id: 'main', main: true, hasSoul: true, sessionsError: null, problems: [] }])
    const out = join(layout.importDir, 'run-1', 'main')
    expect(await h.stage(claw, 'main', out, false)).toEqual({ problems: [], leftOut: [], notBrought: ['TOOLS.md'] })
    expect(fs.readFileSync(join(out, 'SOUL.md'), 'utf8')).toBe('Be kind.')
    expect(snapshotTree(claw.path)).toEqual(before)
    expect(await codeOf(h.scan({ kind: 'hermes', path: join(HOME, 'missing') }))).toBe('importer.noSource')
    expect(await h.retired(join(layout.home, 'none.db'))).toEqual([])
  })
})

it('without an active core: the engine is missing', async () => {
  expect(await codeOf(createHelper(layout, script('')).scan(source()))).toBe('importer.engineMissing')
})

it('the scripts lie beside the packaged app, or in the checkout', () => {
  expect(importerScriptDir({ isPackaged: true, getAppPath: () => '/app.asar' }, '/Resources')).toBe('/Resources/engine-importer')
  expect(importerScriptDir({ isPackaged: false, getAppPath: () => '/checkout/app' }, '/Resources')).toBe('/checkout/app/engine/importer')
})
