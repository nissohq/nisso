// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'node:fs'
import { join } from 'node:path'
import { decodeError } from '../../shared/i18n/errors'
import { createProfileViaCli, deleteProfileViaCli, foreignProfileProcess, renameProfileViaCli, type ProfileCliDeps } from './profile-cli'
import type { CliResult } from './types'
import { isolateHome } from './fixtures'

const codeOf = async (p: Promise<unknown>): Promise<string | null> =>
  p.then(
    () => null,
    (e) => decodeError(e)?.code ?? null
  )

const ROOT = '/U/x/Library/Application Support/nisso/engine'

function deps(o: { result?: Partial<CliResult>; ps?: string[]; launchAgents?: string } = {}) {
  const calls: { args: string[]; homeShim?: boolean }[] = []
  const admin = { soul: [] as unknown[], model: [] as unknown[], disabled: [] as string[] }
  const d: ProfileCliDeps = {
    engine: {
      home: () => join(ROOT, 'home'),
      profileDir: (p: string) => join(ROOT, 'home', 'profiles', p),
      cli: async (args, opts) => {
        calls.push({ args, homeShim: opts?.homeShim })
        return { code: 0, stdout: '', stderr: '', ...o.result }
      }
    },
    launchAgentsDir: o.launchAgents ?? '/nonexistent-launch-agents',
    processes: async () => o.ps ?? [],
    saveSoul: async (p, c) => void admin.soul.push([p, c]),
    setModel: async (provider, model, profile) => {
      admin.model.push([provider, model, profile])
      return null
    },
    skills: async () => [
      { name: 'a', enabled: true },
      { name: 'b', enabled: true },
      { name: 'c', enabled: false }
    ],
    setSkillEnabled: async (n, on) => {
      if (!on) admin.disabled.push(n)
    }
  }
  return { d, calls, admin }
}

describe('profile lifecycle through the pinned CLI (fix wave C1)', () => {
  let HOME: string
  beforeEach(() => {
    HOME = isolateHome()
  })

  it('create: one CLI child with the home shim and --no-alias, then SOUL, model and the skill selection over HTTP', async () => {
    const { d, calls, admin } = deps({ result: { stdout: "Profile 'work' created\n⚠ Skills could not be seeded.\n" } })
    const r = await createProfileViaCli(d, {
      name: 'work', description: 'Writes.', soul: 'Be kind.', clone_from: 'default', provider: 'anthropic', model: 'claude-x',
      keep_skills: ['a'], mirror_credentials: true, share_auth: false, clone_channels: false
    })
    expect(calls).toEqual([{ args: ['profile', 'create', 'work', '--no-alias', '--clone-from', 'default', '--isolated-auth', '--description', 'Writes.'], homeShim: true }])
    expect(admin.soul).toEqual([['work', 'Be kind.']])
    expect(admin.model).toEqual([['anthropic', 'claude-x', 'work']])
    expect(admin.disabled).toEqual(['b'])
    expect(r).toEqual({ name: 'work', path: join(ROOT, 'home', 'profiles', 'work'), modelError: null, warnings: ['Skills could not be seeded.'] })
  })

  it('create without shared keys: no clone (the CLI refuses --no-credentials with a clone), --no-credentials', async () => {
    const { d, calls } = deps()
    await createProfileViaCli(d, { name: 'solo', clone_from: 'default', mirror_credentials: false, share_auth: false })
    expect(calls[0].args).toEqual(['profile', 'create', 'solo', '--no-alias', '--no-credentials'])
  })

  it('create: a refusing CLI is a LocalizedError carrying its message, and nothing else runs', async () => {
    const { d, admin } = deps({ result: { code: 1, stderr: "Error: Profile 'work' already exists\n" } })
    const e = await createProfileViaCli(d, { name: 'work', soul: 'x' }).catch((x) => x)
    expect(decodeError(e)).toEqual({ code: 'engine.profileCliFailed', params: { detail: "Error: Profile 'work' already exists" } })
    expect(admin.soul).toEqual([])
  })

  it('create refuses a name that is not one plain profile id, before any CLI child', async () => {
    const { d, calls } = deps()
    expect(await codeOf(createProfileViaCli(d, { name: '--clone-all' }))).toBe('engine.profileNameInvalid')
    expect(await codeOf(createProfileViaCli(d, { name: '../x' }))).toBe('engine.profileNameInvalid')
    expect(calls).toEqual([])
  })

  it('delete: CLI child with the home shim and -y when nothing of the user carries the name', async () => {
    const { d, calls } = deps({ ps: ['123 /usr/bin/python3 -m http.server', `456 ${ROOT}/runtime/c/hermes/bin/hermes -p work gateway run`] })
    await deleteProfileViaCli(d, 'work')
    expect(calls).toEqual([{ args: ['profile', 'delete', 'work', '--yes'], homeShim: true }])
  })

  it("delete is refused when the user's own launchd gateway job has the same name (the pinned delete unloads it)", async () => {
    const la = join(HOME, 'Library', 'LaunchAgents')
    fs.mkdirSync(la, { recursive: true })
    fs.writeFileSync(join(la, 'ai.hermes.gateway-work.plist'), '<plist/>')
    const { d, calls } = deps({ launchAgents: la })
    expect(await codeOf(deleteProfileViaCli(d, 'work'))).toBe('engine.profileOpUnsafe')
    expect(await codeOf(renameProfileViaCli(d, 'work', 'job'))).toBe('engine.profileOpUnsafe')
    expect(calls).toEqual([])
    // Another name is fine.
    await deleteProfileViaCli(d, 'other')
    expect(calls).toHaveLength(1)
  })

  it("delete is refused while an engine backend outside the engine runs a same-named profile (the pinned delete kills those)", async () => {
    const { d, calls } = deps({ ps: ['789 /Users/x/.local/bin/hermes -p work gateway run'] })
    expect(await codeOf(deleteProfileViaCli(d, 'work'))).toBe('engine.profileOpUnsafe')
    expect(calls).toEqual([])
  })

  it('delete is refused when the process list cannot be read', async () => {
    const { d, calls } = deps()
    d.processes = async () => {
      throw new Error('ps failed')
    }
    expect(await codeOf(deleteProfileViaCli(d, 'work'))).toBe('engine.profileOpUnsafe')
    expect(calls).toEqual([])
  })

  it('rename: CLI child with the home shim', async () => {
    const { d, calls } = deps()
    expect(await renameProfileViaCli(d, 'work', 'job')).toEqual({ name: 'job' })
    expect(calls).toEqual([{ args: ['profile', 'rename', 'work', 'job'], homeShim: true }])
  })

  it('rename: a shown name of its own goes, or the bot would keep showing it', async () => {
    const { d } = deps()
    d.engine.profileDir = (p) => join(HOME, p)
    fs.mkdirSync(join(HOME, 'new'))
    fs.writeFileSync(join(HOME, 'new', 'profile.yaml'), 'description: Writes.\ndisplay_name: Dev\n')
    await renameProfileViaCli(d, 'dev-nisso', 'new')
    expect(fs.readFileSync(join(HOME, 'new', 'profile.yaml'), 'utf8')).toBe('description: Writes.\n')
  })

  it('foreignProfileProcess matches the selectors the engine matches, only on the engine backends outside the engine', () => {
    const yes = [
      '1 /opt/homebrew/bin/hermes -p work serve',
      '2 /Users/x/.hermes/hermes-agent/venv/bin/python -m hermes_cli.main --profile work gateway run',
      '3 hermes --profile=WORK dashboard',
      '4 /usr/bin/python3 /x/hermes-gateway --profile work gateway'
    ]
    const no = [
      '5 hermes -p work chat',
      '6 hermes -p workshop serve',
      `7 ${ROOT}/runtime/c/hermes/bin/hermes -p work serve`,
      '8 vim work serve hermes.txt -p',
      '9 /usr/bin/python3 -m http.server -p work serve'
    ]
    for (const l of yes) expect(foreignProfileProcess(l, 'work', ROOT), l).toBe(true)
    for (const l of no) expect(foreignProfileProcess(l, 'work', ROOT), l).toBe(false)
  })
})
