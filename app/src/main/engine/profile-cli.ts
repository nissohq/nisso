/**
 * Profile lifecycle in built-in mode (fix wave C1): create, rename and delete run as one-off children of the pinned
 * `hermes profile …` CLI with HOME = the engine's home shim, never through serve's HTTP API (serve keeps the real HOME).
 *
 * Why (the engine v0.23.6, a6d60eda):
 * - `POST /api/profiles` provisions with `alias=True` (hermes_cli/profile_provision.py:65, web_routers/profiles.py:779-785)
 *   and import writes a wrapper too (web_routers/profiles.py:1058-1060): `~/.local/bin/<name>` under HOME
 *   (profiles.py:309-310, 559-582). Rename/delete remove `~/.local/bin/<name>` (profiles.py:1707, 1775, 2286): with the
 *   real HOME that is the user's own same-named wrapper. Under the shim every wrapper path is inside the engine; create
 *   also passes `--no-alias` (subcommands/profile.py:40-41), and a create forwarded to a live gateway is always
 *   no-alias (profile_provision_gateway.py:48-54).
 * - What the pinned delete/rename reach outside HOME, and why the guard below checks for it first:
 *   `_cleanup_gateway_service` resolves `~/Library/LaunchAgents/ai.hermes.gateway-<name>.plist` from the password
 *   database, not HOME (gateway.py:2765-2780; the suffix is the profile name, gateway.py:2179-2204), and unloads and
 *   unlinks it when its plist pins no HERMES_HOME (profiles_service_cleanup.py:17-28, profiles.py:1884-1890). Delete
 *   also ends every same-user engine backend whose argv selects a profile of that name (`-p/--profile`, no home check:
 *   profiles.py:1543-1594, 1613-1630). So a name the user's own engine uses for a launchd job or a running backend is
 *   refused (`engine.profileOpUnsafe`); everything else the pinned code touches is under HERMES_HOME or the shim.
 */
import fs from 'node:fs'
import { join } from 'node:path'
import { LocalizedError } from '../../shared/i18n/errors'
import { setDisplayName } from './profile-name'
import type { CliResult } from './types'

/** The engine's profile id (hermes_constants.py:415). */
const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/
const BACKEND = new Set(['serve', 'dashboard', 'gateway'])
const MARKERS = ['hermes_cli.main', 'hermes-gateway', 'tui_gateway']

export interface ProfileCliDeps {
  engine: {
    home(): string
    profileDir(profile: string): string
    cli(args: string[], opts?: { cwd?: string; homeShim?: boolean }): Promise<CliResult>
  }
  /** The user's real `~/Library/LaunchAgents` (read only: one existsSync). */
  launchAgentsDir: string
  /** `ps -axww -o pid=,command=` lines; rejects when the list cannot be read. */
  processes(): Promise<string[]>
  saveSoul(profile: string, content: string): Promise<void>
  /** Null when set, else the error text. */
  setModel(provider: string, model: string, profile: string): Promise<string | null>
  skills(profile: string): Promise<{ name: string; enabled: boolean }[]>
  setSkillEnabled(name: string, enabled: boolean, profile: string): Promise<void>
}

const id = (name: unknown): string => {
  const n = typeof name === 'string' ? name.trim() : ''
  if (!PROFILE_ID.test(n)) throw new LocalizedError('engine.profileNameInvalid')
  return n
}

/** The engine root: `<userData>/engine` (the parent of its engine home). */
const engineRoot = (d: ProfileCliDeps): string => join(d.engine.home(), '..')

/** True when `line` (one `ps` row) is an engine backend outside `root` that selects profile `name` the way the pinned
 * delete matches it (profiles.py:1508-1541). Conservative: any token named `hermes*` or an entry marker counts. */
export function foreignProfileProcess(line: string, name: string, root: string): boolean {
  if (line.includes(root)) return false
  const argv = line.trim().split(/\s+/).slice(1)
  const isEngine = argv.some((t) => (t.split('/').pop() ?? '').toLowerCase().startsWith('hermes')) || MARKERS.some((m) => line.includes(m))
  if (!isEngine || !argv.some((t) => BACKEND.has(t.toLowerCase()))) return false
  const want = name.toLowerCase()
  return argv.some((t, i) => ((t === '-p' || t === '--profile') && argv[i + 1]?.toLowerCase() === want) || (t.startsWith('--profile=') && t.slice(10).toLowerCase() === want))
}

/** Refuses (`engine.profileOpUnsafe`) a delete/rename the pinned CLI would let reach the user's own engine. */
async function assertNameIsOurs(d: ProfileCliDeps, name: string, checkProcesses: boolean): Promise<void> {
  if (fs.existsSync(join(d.launchAgentsDir, `ai.hermes.gateway-${name}.plist`))) throw new LocalizedError('engine.profileOpUnsafe', { name })
  if (!checkProcesses) return
  const root = engineRoot(d)
  // No process list, no proof: refused like a match.
  const lines = await d.processes().catch(() => null)
  if (!lines || lines.some((l) => foreignProfileProcess(l, name, root))) throw new LocalizedError('engine.profileOpUnsafe', { name })
}

async function run(d: ProfileCliDeps, args: string[]): Promise<CliResult> {
  const r = await d.engine.cli(args, { homeShim: true })
  if (r.code !== 0) {
    const detail = (r.stderr.trim() || r.stdout.trim()).split('\n').filter(Boolean).pop() ?? ''
    throw new LocalizedError('engine.profileCliFailed', { detail })
  }
  return r
}

const warningsOf = (stdout: string): string[] =>
  stdout
    .split('\n')
    .filter((l) => l.startsWith('⚠'))
    .map((l) => l.replace(/^⚠\s*/, '').trim())
    .filter(Boolean)

const s = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/**
 * `POST /api/profiles`' body (the fields the app sends) as `hermes profile create --no-alias`, then SOUL, model and the
 * skill selection over HTTP (those are profile-file writes, no HOME involved). A clone without shared keys cannot be
 * expressed (the CLI refuses `--no-credentials` with a clone, profile_cmd.py:200-208): that bot starts fresh, keys-free.
 */
export async function createProfileViaCli(
  d: ProfileCliDeps,
  body: Record<string, unknown>
): Promise<{ name: string; path: string; modelError: string | null; warnings: string[] }> {
  const name = id(body.name)
  const share = body.mirror_credentials !== false
  const from = s(body.clone_from)
  const args = ['profile', 'create', name, '--no-alias']
  if (from && share) args.push('--clone-from', id(from))
  if (!share) args.push('--no-credentials')
  else if (body.share_auth === false) args.push('--isolated-auth')
  if (s(body.description)) args.push('--description', s(body.description))
  const r = await run(d, args)
  const warnings = warningsOf(r.stdout)
  if (typeof body.soul === 'string') await d.saveSoul(name, body.soul)
  let modelError: string | null = null
  if (s(body.provider) && s(body.model)) modelError = await d.setModel(s(body.provider), s(body.model), name)
  const keep = Array.isArray(body.keep_skills) ? body.keep_skills.filter((x): x is string => typeof x === 'string') : []
  if (keep.length) {
    for (const sk of await d.skills(name)) {
      if (sk.enabled && !keep.includes(sk.name)) {
        await d.setSkillEnabled(sk.name, false, name).catch((e: unknown) => warnings.push(`${sk.name}: ${e instanceof Error ? e.message : String(e)}`))
      }
    }
  }
  return { name, path: d.engine.profileDir(name), modelError, warnings }
}

/** `hermes profile delete <name> --yes` once nothing of the user's own engine carries the name. */
export async function deleteProfileViaCli(d: ProfileCliDeps, name: string): Promise<{ settlementPending: boolean; retryCommand: string | null }> {
  const n = id(name)
  await assertNameIsOurs(d, n, true)
  await run(d, ['profile', 'delete', n, '--yes'])
  return { settlementPending: false, retryCommand: null }
}

/** `hermes profile rename <old> <new>` once the user's own engine has no launchd job of the old name. */
export async function renameProfileViaCli(d: ProfileCliDeps, oldName: string, newName: string): Promise<{ name: string }> {
  const o = id(oldName)
  const n = id(newName)
  await assertNameIsOurs(d, o, false)
  await run(d, ['profile', 'rename', o, n])
  // An imported bot has a shown name of its own, which would hide the new one.
  try {
    setDisplayName(d.engine.profileDir(n), null)
  } catch {
    /* it is renamed all the same */
  }
  return { name: n }
}
