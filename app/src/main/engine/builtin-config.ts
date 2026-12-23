import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { LocalizedError } from '../../shared/i18n/errors'
import { isMap, parseDocument, stringify } from 'yaml'
import { StateFile } from '../state-file'
import type { MemoryBackend } from '../../shared/engine'
import { cheapestModel } from './cheap-models'
import { HINDSIGHT_BRIDGE_LLM_TIMEOUT, LLM_BRIDGE_MAX_CONCURRENT, LLM_BRIDGE_MODEL } from './llm-bridge'
import { assertBuiltinPath, type BuiltinLayout } from './paths'
import { isMemoryProfile } from '../../shared/memory-view'

/** Point a profile's Hindsight config at the built-in Hindsight, keeping every other key. */
export function writeHindsightConfig(layout: BuiltinLayout, port: number, profile = 'default'): void {
  // A profile name is one plain path segment, so it cannot leave the profiles dir.
  if (!isMemoryProfile(profile)) throw new LocalizedError('engine.pathOutside')
  const dir = profile === 'default' ? join(layout.home, 'hindsight') : join(layout.home, 'profiles', profile, 'hindsight')
  const file = assertBuiltinPath(join(dir, 'config.json'), layout)
  const sf = new StateFile(file)
  const cur = sf.read<unknown>({})
  const keep = cur && typeof cur === 'object' && !Array.isArray(cur) ? (cur as Record<string, unknown>) : {}
  sf.write({ ...keep, mode: 'local_external', api_url: `http://127.0.0.1:${port}`, bank_id: `${profile}-default` })
}

/** The Hindsight LLM settings as `KEY=value` lines, mode 0600; null removes the file. Older cores only (no LLM bridge):
 * with the bridge, writeHindsightBridgeEnv is the only writer and no provider key reaches this file. */
export function writeHindsightEnv(layout: BuiltinLayout, llm: { provider: string; model: string; apiKey: string } | null): void {
  if (llm === null) {
    fs.rmSync(assertBuiltinPath(layout.hindsightEnv, layout), { force: true })
    return
  }
  writeEnvFile(layout, {
    // hindsight-api 0.9.1's names (hindsight_api/config.py:148-150).
    HINDSIGHT_API_LLM_PROVIDER: llm.provider,
    HINDSIGHT_API_LLM_MODEL: llm.model,
    HINDSIGHT_API_LLM_API_KEY: llm.apiKey
  })
}

/** Hindsight's LLM through the app's LLM bridge (nisso_memory/llm_bridge.py): its OpenAI-compatible provider on
 * `http://127.0.0.1:<port>/v1`, the model the bridge lists, and this run's bridge token as the "API key" (the real model
 * and auth are the engine's `nisso_hindsight` auxiliary task). hindsight-api 0.9.1's names (config.py:148-156, 703).
 * Concurrency 4 (its default is 32; the bridge caps at the same): the calls share the user's subscription with the
 * agent. Timeout 150 s (its default is 120): above the bridge's total deadline per request (100 s, retries included),
 * so a slow request is answered (504) before Hindsight re-sends it. The startup verification call is skipped: the app
 * checks the bridge itself, and every Hindsight start would otherwise spend one LLM call. */
export function writeHindsightBridgeEnv(layout: BuiltinLayout, bridge: { port: number; token: string }): void {
  if (!Number.isInteger(bridge.port) || bridge.port <= 0 || bridge.port > 65535 || !/^[0-9A-Za-z_-]{32,}$/.test(bridge.token)) {
    throw new LocalizedError('engine.envValueInvalid')
  }
  writeEnvFile(layout, {
    HINDSIGHT_API_LLM_PROVIDER: 'openai',
    HINDSIGHT_API_LLM_BASE_URL: `http://127.0.0.1:${bridge.port}/v1`,
    HINDSIGHT_API_LLM_MODEL: LLM_BRIDGE_MODEL,
    HINDSIGHT_API_LLM_API_KEY: bridge.token,
    HINDSIGHT_API_LLM_MAX_CONCURRENT: String(LLM_BRIDGE_MAX_CONCURRENT),
    HINDSIGHT_API_LLM_TIMEOUT: String(HINDSIGHT_BRIDGE_LLM_TIMEOUT),
    HINDSIGHT_API_SKIP_LLM_VERIFICATION: 'true'
  })
}

function writeEnvFile(layout: BuiltinLayout, vars: Record<string, string>): void {
  const file = assertBuiltinPath(layout.hindsightEnv, layout)
  for (const v of Object.values(vars)) if (/[\r\n\0]/.test(v)) throw new LocalizedError('engine.envValueInvalid')
  fs.mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, Object.entries(vars).map(([k, v]) => `${k}=${v}\n`).join(''), { mode: 0o600 })
    fs.chmodSync(tmp, 0o600)
    fs.renameSync(tmp, file)
  } catch (e) {
    fs.rmSync(tmp, { force: true })
    throw e
  }
}

/** The parsed hindsight.env (`KEY=value` lines; `#` comments and blanks skipped); {} when missing. */
export function readHindsightEnv(layout: BuiltinLayout): Record<string, string> {
  let text: string
  try {
    text = fs.readFileSync(layout.hindsightEnv, 'utf8')
  } catch {
    return {}
  }
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const i = line.indexOf('=')
    if (i <= 0) continue
    const k = line.slice(0, i).trim()
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) out[k] = line.slice(i + 1)
  }
  return out
}

/** `auth.adopt_external_logins: false` in the engine's root config and every profile's (fix wave I1). It is the
 * supported opt-out of borrowing Claude Code's (and Codex CLI's) login: with it, the only reader of the borrowed login
 * returns nothing (agent/anthropic_credentials.py:366-374, agent/credential_sources.py:32-49), so the Keychain item and
 * ~/.claude/.credentials.json are never read, refreshed or rotated. Other keys and comments are kept; an already-off
 * file is not rewritten. A config that is not a mapping is refused (`engine.configInvalid`), never overwritten. */
export function disableExternalLogins(layout: BuiltinLayout): void {
  for (const f of configFiles(layout)) setAdoptOff(assertBuiltinPath(f, layout))
}

/** The named profiles under `<home>/profiles` (plain path segments only). */
export function profileNames(layout: BuiltinLayout): string[] {
  try {
    return fs
      .readdirSync(join(layout.home, 'profiles'), { withFileTypes: true })
      .filter((e) => e.isDirectory() && isMemoryProfile(e.name))
      .map((e) => e.name)
  } catch {
    return []
  }
}

/** The root config.yaml and every profile's. */
function configFiles(layout: BuiltinLayout): string[] {
  return [join(layout.home, 'config.yaml'), ...profileNames(layout).map((n) => join(layout.home, 'profiles', n, 'config.yaml'))]
}

function setAdoptOff(file: string): void {
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    text = ''
  }
  const doc = parseDocument(text)
  if (doc.errors.length || (doc.contents !== null && !isMap(doc.contents))) throw new LocalizedError('engine.configInvalid')
  if (doc.getIn(['auth', 'adopt_external_logins']) === false) return
  const auth = doc.get('auth')
  if (auth !== undefined && auth !== null && !isMap(auth)) throw new LocalizedError('engine.configInvalid')
  doc.setIn(['auth', 'adopt_external_logins'], false)
  fs.mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, doc.toString(), { mode: modeOf(file) })
    fs.renameSync(tmp, file)
  } catch (e) {
    fs.rmSync(tmp, { force: true })
    throw e
  }
}

/** The engine's memory provider for the engine (`memory.provider`): the bundled light memory, the engine-side Hindsight
 * plugin, or the engine's own `builtin` (MEMORY.md only). */
export type ManagedMemoryProvider = 'nisso_memory' | 'hindsight' | 'builtin'

/** The provider for a backend (spec §5): nisso → nisso_memory when the core declares it (else builtin); hindsight → the engine-side plugin only when the core
 * pack bundles it and the Hindsight pack is active, else `builtin` (the app's own writers, today's behaviour);
 * none → builtin. */
export function managedMemoryProvider(backend: MemoryBackend, o: { nissoPlugin: boolean; hindsightPlugin: boolean; hindsightPack: boolean }): ManagedMemoryProvider {
  // A core that does not declare the bundled provider (an older pack) would name a provider the engine cannot load.
  if (backend === 'nisso') return o.nissoPlugin ? 'nisso_memory' : 'builtin'
  if (backend === 'hindsight' && o.hindsightPlugin && o.hindsightPack) return 'hindsight'
  return 'builtin'
}

/** `<engine>/managed/config.yaml`: `auth.adopt_external_logins: false` plus `memory.provider`, the managed scope every
 * Engine child points at (HERMES_MANAGED_DIR, env.ts). Managed values win at the leaf for every profile and cannot be
 * saved over (config.py:2058-2073, 2228-2240), so a profile created later by the agent or the gateway never borrows
 * Claude Code's login, not even before the next start (re-review of I1), and every profile uses the chosen memory.
 * The app owns the file and rewrites it whole, only when it changes. `lspExclude: 'keep'` (the lent folders cannot be
 * read) keeps the file's `lsp` as it is: dropping it would let language servers into lent folders.
 * `model_catalog.enabled: false` (privacy): the gateway would download the engine maker's model list and OpenRouter's
 * every 20 minutes (gateway/run_watchers.py:446, hermes_cli/model_catalog.py:292); the pickers use the bundled lists. */
export function writeManagedPolicy(layout: BuiltinLayout, o: { memoryProvider?: ManagedMemoryProvider; /** lspExcludeFor's. */ lspExclude?: string[] | 'keep'; /** The VPS's own browser (core/vps/browser.ts). */ browser?: string | null } = {}): void {
  const file = assertBuiltinPath(join(layout.managedDir, 'config.yaml'), layout)
  const lsp = o.lspExclude === 'keep' ? keptLsp(file) : o.lspExclude?.length ? stringify({ lsp: { exclude_roots: o.lspExclude } }) : ''
  const want = `auth:\n  adopt_external_logins: false\nmemory:\n  provider: ${o.memoryProvider ?? 'nisso_memory'}\n${ownModelCatalog(layout) ? '' : 'model_catalog:\n  enabled: false\n'}${o.browser ? stringify({ browser: { executable_path: o.browser } }) : ''}${lsp}`
  try {
    if (fs.readFileSync(file, 'utf8') === want) return
  } catch {
    /* missing: written below */
  }
  writeAtomic(file, want)
}

/** True when a config turned the engine's model list download on, or names a list of its own: the managed scope would win
 * over it, so then it does not pin the key. One scope serves every profile, so one profile's choice lifts it for all. */
function ownModelCatalog(layout: BuiltinLayout): boolean {
  return configFiles(layout).some((f) => {
    try {
      const c = (parseDocument(fs.readFileSync(f, 'utf8')).toJS() as { model_catalog?: { enabled?: unknown; url?: unknown; providers?: unknown } | null } | null)?.model_catalog
      if (!c || typeof c !== 'object' || c.enabled === false) return false
      return c.enabled === true || !!c.url || (!!c.providers && Object.keys(c.providers).length > 0)
    } catch {
      return false // missing or broken: nothing was chosen there
    }
  })
}

/** The managed file's `lsp` section as YAML, '' when it has none. A file that cannot be read or parsed is logged and
 * gets none: it is then written whole again, so the engine starts (a language server starts only in a git worktree,
 * and a lent folder cannot lie in one). */
function keptLsp(file: string): string {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Engine: the managed config cannot be read; written anew without its lsp list:', e instanceof Error ? e.message : e)
    return ''
  }
  const doc = parseDocument(text)
  if (doc.errors.length || !isMap(doc.contents)) {
    if (doc.contents !== null || doc.errors.length) console.error('Engine: the managed config is broken; written anew without its lsp list')
    return ''
  }
  return doc.get('lsp') === undefined ? '' : stringify({ lsp: (doc.toJS() as { lsp: unknown }).lsp })
}

/** A path as an fnmatch pattern that matches only itself (the engine's lsp.exclude_roots), and that no `${VAR}` expands. */
const literalGlob = (p: string): string => p.replace(/[[\]*?$]/g, (c) => `[${c}]`)

/** `<engine>/lsp-own.json`: each config's own `lsp.exclude_roots` as last seen (by its path in the home). Once the
 * managed scope pins the key, the engine's save_config leaves it out of the profile's file (config.py:2228), so the app keeps
 * it here and it is never lost. */
const lspOwnFile = (layout: BuiltinLayout): string => assertBuiltinPath(join(layout.root, 'lsp-own.json'), layout)

/** One config's own list: `gone` when it has no file, `unknown` when it cannot be read or the key is not a list, `none`
 * when it has no such key. */
function ownList(file: string): string[] | 'none' | 'gone' | 'unknown' {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'unknown'
  }
  try {
    const doc = parseDocument(text)
    if (doc.errors.length) return 'unknown'
    const v = (doc.toJS() as { lsp?: { exclude_roots?: unknown } } | null)?.lsp?.exclude_roots
    if (v === undefined) return 'none'
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : 'unknown'
  } catch {
    return 'unknown'
  }
}

/** Every config's own `lsp.exclude_roots`, as it is now or, if the engine dropped it, as it was last seen. The managed
 * list takes their place, so it carries them. The managed scope is one for every profile (HERMES_MANAGED_DIR of each
 * Engine process, managed_scope.py:45), so a profile's list cannot be kept to itself: all get them all, which only
 * keeps language servers out of more folders.
 * A config's present list is the one. A config without the key had it dropped by the engine only while the managed scope
 * pins it (save_config strips exactly the pinned leaves, config.py:2228); otherwise the user removed it, and so it is
 * gone. While it is pinned the two cannot be told apart (both leave the key out), so the last list stays: a profile
 * clears its own with `exclude_roots: []`. A profile that is no more takes its list with it. */
function ownLspExcludes(layout: BuiltinLayout, lent: string[]): string[] {
  const file = lspOwnFile(layout)
  const read = readOwnRecord(file)
  let seen: Record<string, string[]> = {}
  let recovered: string[] | null = null
  let mayWrite = true
  if (read.ok) seen = read.seen
  else {
    // Broken: what the engine dropped from the profiles is known only from the managed list now. It is kept aside, never
    // overwritten blindly; if it cannot be moved, nothing is written over it.
    recovered = droppedFromManaged(layout, lent)
    const aside = `${file}.broken-${Date.now()}-${randomBytes(4).toString('hex')}` // unique, also within one ms
    try {
      fs.renameSync(file, aside)
      console.error(`Engine: ${file} could not be read; kept as ${aside}, the profiles' own language server exclusions taken from the managed config`)
    } catch (e) {
      mayWrite = false
      console.error(`Engine: ${file} could not be read nor moved aside; left as it is:`, e instanceof Error ? e.message : e)
    }
  }
  let pinned: boolean
  try {
    pinned = managedExcludes(layout) !== null
  } catch {
    pinned = true // cannot be told: the engine may have dropped them
  }
  const next: Record<string, string[]> = {}
  for (const f of configFiles(layout)) {
    const now = ownList(f)
    const key = relative(layout.home, f)
    if (Array.isArray(now)) next[key] = now
    else if (now === 'gone') continue
    // Whose they were is not known: each config that may have lost its own list (the engine dropped it) gets them.
    else if (recovered) next[key] = recovered
    else if (Object.hasOwn(seen, key) && (now === 'unknown' || pinned)) next[key] = seen[key]
  }
  if (mayWrite && (recovered || JSON.stringify(next) !== JSON.stringify(seen))) writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`)
  return Object.values(next).flatMap((l) => (Array.isArray(l) ? l.filter((x) => typeof x === 'string') : []))
}

/** lsp-own.json: missing is an empty record; one that cannot be read or is not an object is broken. */
function readOwnRecord(file: string): { ok: true; seen: Record<string, string[]> } | { ok: false } {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { ok: true, seen: {} } : { ok: false }
  }
  try {
    const v = JSON.parse(text) as unknown
    if (v && typeof v === 'object' && !Array.isArray(v)) return { ok: true, seen: v as Record<string, string[]> }
  } catch {
    /* broken */
  }
  return { ok: false }
}

/** The managed scope's `lsp.exclude_roots`; null when it does not pin the key (or has no file). Throws when the file
 * cannot be read or parsed. */
function managedExcludes(layout: BuiltinLayout): string[] | null {
  let text: string
  try {
    text = fs.readFileSync(assertBuiltinPath(join(layout.managedDir, 'config.yaml'), layout), 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
  const doc = parseDocument(text)
  if (doc.errors.length) throw new LocalizedError('engine.configInvalid')
  const v = (doc.toJS() as { lsp?: { exclude_roots?: unknown } } | null)?.lsp?.exclude_roots
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : null
}

/** What the managed list holds besides the lent folders: the profiles' own lists as they were carried last. */
function droppedFromManaged(layout: BuiltinLayout, lent: string[]): string[] {
  const ours = new Set(lent.flatMap(spellings).map(literalGlob))
  try {
    return (managedExcludes(layout) ?? []).filter((x) => !ours.has(x))
  } catch (e) {
    console.error('Engine: the managed config cannot be read:', e instanceof Error ? e.message : e)
    return []
  }
}

/** macOS's data volume: every folder of the user is also reachable under it (sharing/folder.ts). */
const DATA_VOLUME = '/System/Volumes/Data'

/** A folder as it was given and as the disk knows it, each also through the data volume's second door (and without it
 * when given through it): the engine matches the root it found, spelt any of these ways, letter for letter
 * (fnmatchcase, agent/lsp/manager.py:311). */
function spellings(p: string): string[] {
  const out = new Set([p])
  try {
    out.add(fs.realpathSync.native(p))
  } catch {
    /* not on the disk now: as given */
  }
  for (const s of [...out]) {
    if (s.startsWith(`${DATA_VOLUME}/`)) out.add(s.slice(DATA_VOLUME.length))
    else if (process.platform === 'darwin' && isAbsolute(s)) out.add(`${DATA_VOLUME}${s}`)
  }
  return [...out]
}

/** `lsp.exclude_roots` for the managed scope: no language server starts in a folder ever lent (a guest's files could
 * make it run code, agent/lsp/manager.py), nor where a profile excludes one itself. A bare path covers what is under it.
 * Empty when nothing was ever lent: then the managed scope does not pin the key, and the profiles keep their own. */
export function lspExcludeFor(layout: BuiltinLayout, lent: string[]): string[] {
  if (!lent.length) return []
  return [...new Set([...lent.flatMap(spellings).map(literalGlob), ...ownLspExcludes(layout, lent)])]
}

/** The managed scope's `lsp.exclude_roots` now, when something is lent while the engine runs; the rest of the file
 * stays. Without the file nothing is written: the engine's start writes it whole. */
export function updateManagedLsp(layout: BuiltinLayout, lent: string[]): void {
  const file = assertBuiltinPath(join(layout.managedDir, 'config.yaml'), layout)
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return
  }
  const doc = parseDocument(text)
  if (doc.errors.length || !isMap(doc.contents)) throw new LocalizedError('engine.configInvalid')
  const roots = lspExcludeFor(layout, lent)
  if (roots.length) doc.setIn(['lsp', 'exclude_roots'], roots)
  else doc.delete('lsp')
  const want = doc.toString()
  if (want !== text) writeAtomic(file, want)
}

/**
 * The engine's per-start policy, shared by the built-in engine and the VPS (review I1): the managed scope (login
 * opt-out + memory.provider for the backend) and nisso_memory's side-task pins (only in nisso mode). A broken profile
 * config costs only the pins (logged).
 */
export function applyEnginePolicy(layout: BuiltinLayout, o: { backend: MemoryBackend; nissoPlugin: boolean; hindsightPlugin: boolean; hindsightPack: boolean; browser?: string | null }): void {
  writeManagedPolicy(layout, { memoryProvider: managedMemoryProvider(o.backend, o), browser: o.browser })
  disableExternalLogins(layout)
  try {
    pinMemoryAuxModels(layout, { enabled: o.backend === 'nisso' })
  } catch (e) {
    console.error('Engine: could not pin the memory side tasks:', e instanceof Error ? e.message : e)
  }
}

/** The app's side tasks (the engine auxiliary task keys): nisso_memory's extraction and digest (nisso_memory/extract.py and
 * digest.py), the built-in Hindsight's LLM through the bridge (nisso_memory/llm_bridge.py), and what tells the tasks of a
 * message apart (nisso_projects/cards.py). */
export const NISSO_AUX_TASKS = ['nisso_memory_extract', 'nisso_memory_digest', 'nisso_hindsight', 'nisso_task_cards'] as const
/** Pinned whatever the memory is. */
const CARDS_AUX_TASK = 'nisso_task_cards'
/** The bridge's task: pinned only in Hindsight mode (`hindsight: true`), the others only in nisso mode (`enabled`). */
export const HINDSIGHT_AUX_TASK = 'nisso_hindsight'

type AuxPin = { provider: string; model: string }

/** `<engine>/aux-pins.json`: the last `auxiliary.<task>` value the app wrote per config file (relative to the home).
 * Only a pin that still equals it is the app's; anything else is the user's choice and is never touched (review C). */
const auxPinsFile = (layout: BuiltinLayout): string => assertBuiltinPath(join(layout.root, 'aux-pins.json'), layout)

const pinOf = (v: unknown): AuxPin | null => {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  return typeof o.provider === 'string' && typeof o.model === 'string' ? { provider: o.provider, model: o.model } : null
}
const samePin = (a: AuxPin | null, b: AuxPin | null): boolean => !!a && !!b && a.provider.trim().toLowerCase() === b.provider.trim().toLowerCase() && a.model.trim() === b.model.trim()

/** Pins nisso_memory's side tasks to the cheapest model of each profile's main provider (`auxiliary.<task>` =
 * `{provider, model}` in the root and every profile's config.yaml). The engine's `auto` would run them on the main model.
 * Per profile, not managed: a profile may use another provider (and its own key).
 * - The app manages only its own pins: the value it last wrote (`aux-pins.json`), or, for a pin from before that
 *   record, exactly the table's cheapest model of the pin's provider. Any other pin is the user's and is kept.
 * - Its own pin follows the main provider; it is removed when the provider has no cheap model (auto) or when its task
 *   is off: nisso_memory's tasks with `enabled: false` (the backend is not nisso), the bridge's `nisso_hindsight`
 *   unless `hindsight: true` (the backend is Hindsight).
 * - `profile` limits all of this to that one profile (a share's, which the app writes anew).
 * Other keys and comments are kept; an unchanged file is not rewritten; a config that is not a mapping is refused
 * (`engine.configInvalid`), never overwritten. */
export function pinMemoryAuxModels(layout: BuiltinLayout, o: { enabled?: boolean; hindsight?: boolean; profile?: string } = {}): void {
  const on = (task: string): boolean => (task === CARDS_AUX_TASK || (task === HINDSIGHT_AUX_TASK ? o.hindsight === true : o.enabled !== false))
  const store = new StateFile(auxPinsFile(layout))
  const raw = store.read<unknown>({})
  const record: Record<string, Record<string, AuxPin>> = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, Record<string, AuxPin>>) : {}
  const before = JSON.stringify(record)
  // `profile`: only this one's config, and its record; the others are left as they are.
  const files = o.profile === undefined ? configFiles(layout) : [join(layout.home, 'profiles', o.profile, 'config.yaml')]
  for (const f of files) {
    const file = assertBuiltinPath(f, layout)
    const key = relative(layout.home, file)
    let text: string
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue // no config yet: nothing to pin until a model is set
    }
    const doc = parseDocument(text)
    if (doc.errors.length || (doc.contents !== null && !isMap(doc.contents))) throw new LocalizedError('engine.configInvalid')
    const provider = doc.getIn(['model', 'provider'])
    const main = typeof provider === 'string' ? provider.trim().toLowerCase() : ''
    const cheap = cheapestModel(main)
    const aux = doc.get('auxiliary')
    if (aux !== undefined && aux !== null && !isMap(aux)) throw new LocalizedError('engine.configInvalid')
    const mine = { ...(record[key] ?? {}) }
    let changed = false
    for (const task of NISSO_AUX_TASKS) {
      const node = doc.getIn(['auxiliary', task])
      if (node !== undefined && node !== null && !isMap(node)) throw new LocalizedError('engine.configInvalid')
      const cur = node ? pinOf({ provider: doc.getIn(['auxiliary', task, 'provider']), model: doc.getIn(['auxiliary', task, 'model']) }) : null
      const ours = pinOf(mine[task]) ?? (cur && cheapestModel(cur.provider.trim().toLowerCase()) === cur.model.trim() ? cur : null)
      if (node && !samePin(cur, ours)) {
        delete mine[task] // the user's own choice: never touched again
        continue
      }
      const want: AuxPin | null = cheap && on(task) ? { provider: main, model: cheap } : null
      if (!want) {
        if (node) {
          doc.deleteIn(['auxiliary', task])
          changed = true
        }
        delete mine[task]
        continue
      }
      if (!samePin(cur, want)) {
        doc.setIn(['auxiliary', task], doc.createNode({ provider: want.provider, model: want.model }))
        changed = true
      }
      mine[task] = want
    }
    const left = doc.get('auxiliary')
    if (changed && isMap(left) && left.items.length === 0) doc.delete('auxiliary')
    if (changed) writeAtomic(file, doc.toString())
    if (Object.keys(mine).length) record[key] = mine
    else delete record[key]
  }
  if (JSON.stringify(record) !== before) store.write(record)
}

function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, text, { mode: modeOf(file) })
    fs.renameSync(tmp, file)
  } catch (e) {
    fs.rmSync(tmp, { force: true })
    throw e
  }
}

/** A file that only the user may read stays so when it is replaced. */
const modeOf = (file: string): number => (fs.statSync(file, { throwIfNoEntry: false })?.mode ?? 0o666) & 0o777
