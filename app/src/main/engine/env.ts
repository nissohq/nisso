import fs from 'node:fs'
import os from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { assertBuiltinPath, protectedEngineHomes, realPg0Dir, type BuiltinLayout } from './paths'
import type { PackManifest } from './pack-manifest'

/** Absolute dirs of the models a memory pack ships (pack.json `hindsight.models`). */
export interface HindsightModelDirs {
  hfHubCache: string
  flashrankCache: string
  tiktokenCache: string
}

/** The memory pack's bundled model dirs under its install dir `packDir`; undefined for a pack without bundled models. */
export function hindsightModelDirs(packDir: string, m: PackManifest): HindsightModelDirs | undefined {
  const models = m.hindsight?.models
  if (!models) return undefined
  return {
    hfHubCache: join(packDir, models.hfHubCache),
    flashrankCache: join(packDir, models.flashrankCache),
    tiktokenCache: join(packDir, models.tiktokenCache)
  }
}

const DROP_EXACT = new Set(['PYTHONHOME', 'PYTHONPATH', 'VIRTUAL_ENV', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS'])
/** Every inherited `HERMES_*` goes (Task 15 audit F3): HERMES_HOME, and also HERMES_DESKTOP (with a token it turns on a
 * machine-wide serve reaper, hermes_cli/web_server.py:1264-1268), HERMES_LAUNCHD_LABEL, HERMES_RUNTIME_DIR,
 * HERMES_INSTALL_ROOT, HERMES_GATEWAY_LOCK_DIR and the user's own serve token. */
const DROP_PREFIX = ['HERMES_', 'HINDSIGHT_', 'PG0_', 'NISSO_MEMORY_', 'NISSO_LLM_BRIDGE_']
/** libpq settings (PGHOST, PGPASSWORD, PGDATA, ...) and DATABASE_URL: Hindsight must only see its own pg0. Every inherited
 * Hugging Face / transformers setting (HF_HOME, HF_HUB_CACHE, HF_HUB_OFFLINE, HF_ENDPOINT, HF_TOKEN, TRANSFORMERS_CACHE,
 * SENTENCE_TRANSFORMERS_HOME, ...) and tiktoken cache setting goes too: the model caches are the engine's own, set below. */
const HF_INHERITED = (k: string) =>
  k.startsWith('HF_') ||
  k.startsWith('HUGGINGFACE_') ||
  k.startsWith('TRANSFORMERS_') ||
  k === 'SENTENCE_TRANSFORMERS_HOME' ||
  k === 'TIKTOKEN_CACHE_DIR' ||
  k === 'DATA_GYM_CACHE_DIR'
const HINDSIGHT_DROP = (k: string) => /^PG[A-Z]/.test(k) || k === 'DATABASE_URL' || HF_INHERITED(k)
/** launchd sets XPC_SERVICE_NAME to the job label; inherited from an engine job it would make the child look launchd-run. */
const LAUNCHD_JOB = (k: string, v: string) => k === 'XPC_SERVICE_NAME' && v.startsWith('ai.hermes')

function inside(p: string, base: string): boolean {
  const rel = relative(base, p)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** `path` without segments inside the user's own engine homes (`~/.hermes`, an inherited `HERMES_HOME`) or `~/.pg0`. */
function filterPath(path: string, base: NodeJS.ProcessEnv): string {
  const homes = new Set([os.homedir()])
  if (base.HOME && isAbsolute(base.HOME)) homes.add(base.HOME)
  const forbidden = [...homes].flatMap((h) => [...protectedEngineHomes(h, base), realPg0Dir(h)]).map((f) => resolve(f))
  return path
    .split(':')
    .filter((seg) => seg !== '' && !(isAbsolute(seg) && forbidden.some((f) => inside(resolve(seg), f))))
    .join(':')
}

/** The environment of a built-in child: never the user's own engine/Hindsight/pg0 settings.
 * Both: PATH loses segments inside the user's engine homes and pg0.
 * engine: `HERMES_HOME` = the engine home and `binDir` first on PATH; the real HOME is kept (the bots work on the user's files).
 * hindsight: HOME = the engine's Hindsight home, control plane off, no libpq vars, no inherited HF settings, plus `extra`
 * (the parsed hindsight.env). Model caches are the engine's: HF_HOME under the Hindsight home (writable; huggingface_hub
 * keeps state files there), FlashRank's and tiktoken's caches likewise (their defaults are under /tmp). `opts.hindsightModels` (a pack that ships
 * its models): HF_HUB_CACHE and the FlashRank and tiktoken caches point into the pack and Hindsight runs offline (HF_HUB_OFFLINE,
 * TRANSFORMERS_OFFLINE), so the first start downloads nothing. `opts.pg0Port`: Hindsight's pg0 instance listens there.
 * `opts.homeShim` (engine only): HOME = the engine's home
 * shim, for the profile lifecycle CLI (C1). `opts.memoryLocalDir` (engine only): NISSO_MEMORY_LOCAL_DIR, the active
 * memory-local pack's dir (nisso_memory's local embedder); an inherited one is always dropped. */
export function childEnv(
  kind: 'engine' | 'hindsight',
  layout: BuiltinLayout,
  base: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
  opts: { homeShim?: boolean; hindsightModels?: HindsightModelDirs; pg0Port?: number; databaseUrl?: string; quiet?: boolean; memoryLocalDir?: string | null } = {}
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || DROP_EXACT.has(k) || DROP_PREFIX.some((p) => k.startsWith(p)) || LAUNCHD_JOB(k, v)) continue
    if (kind === 'hindsight' && HINDSIGHT_DROP(k)) continue
    env[k] = v
  }
  const path = filterPath(base.PATH || '/usr/bin:/bin', base) || '/usr/bin:/bin'
  if (kind === 'engine') {
    env.HERMES_HOME = layout.home
    // Host locks and records (host-serve.json/token, host-gateway.json, bot-token locks) default to
    // ~/.local/state/hermes/gateway-locks, shared with the user's engine (gateway/status.py:319-335). Task 15 audit F1.
    env.HERMES_GATEWAY_LOCK_DIR = join(layout.root, 'gateway-locks')
    env.PATH = `${layout.binDir}:${path}`
    // Claude Code's credentials file follows CLAUDE_CONFIG_DIR (agent/anthropic_credentials.py:352-358): an empty engine
    // dir, so the file is never read or rotated. The Keychain item is off via auth.adopt_external_logins (builtin-config).
    env.CLAUDE_CONFIG_DIR = layout.claudeConfigDir
    // The managed scope (hermes_cli/managed_scope.py:44-57; it wins at the leaf over every profile's config.yaml,
    // config.py:2058-2073, and kanban workers keep it, kanban_worker_env.py:43-45): auth.adopt_external_logins: false
    // for every profile from its first load, including profiles the agent or gateway create (builtin-config.ts).
    env.HERMES_MANAGED_DIR = layout.managedDir
    if (opts.homeShim) env.HOME = layout.homeShim
    if (opts.memoryLocalDir) env.NISSO_MEMORY_LOCAL_DIR = opts.memoryLocalDir
  } else {
    for (const [k, v] of Object.entries(extra)) {
      if (DROP_EXACT.has(k) || HINDSIGHT_DROP(k) || k.startsWith('HERMES_') || k.startsWith('NISSO_MEMORY_') || k.startsWith('NISSO_LLM_BRIDGE_')) continue
      env[k] = v
    }
    env.PATH = path
    // Loopback never through a proxy: Hindsight calls the LLM bridge on 127.0.0.1 with its bearer token. Appended to
    // any inherited list, both spellings (httpx and requests read either).
    const noProxy = [...new Set([...`${env.NO_PROXY ?? ''},${env.no_proxy ?? ''}`.split(','), '127.0.0.1', 'localhost'].map((s) => s.trim()).filter(Boolean))].join(',')
    env.NO_PROXY = noProxy
    env.no_proxy = noProxy
    env.HOME = layout.hindsightHome
    // pg0's instance state: PG0_HOME, else ~/.pg0 under HOME (pg0-embedded 0.18.1 README.md:88-93; Task 15 audit). Set explicitly.
    env.PG0_HOME = layout.hindsightPg0
    env.HINDSIGHT_ENABLE_CP = 'false'
    // Its worker takes back what a crash cut off only under the same name. The default is the host name, which on a Mac
    // changes with the network: such work stayed "processing" for good, and blocked the bank's consolidation with it.
    env.HINDSIGHT_API_WORKER_ID = 'nisso'
    // Set after `extra`, so hindsight.env cannot point them elsewhere. HF_HOME = the HF default under this HOME, explicit.
    env.HF_HOME = join(layout.hindsightHome, '.cache', 'huggingface')
    const models = opts.hindsightModels
    // hindsight_api/config.py:506 (HINDSIGHT_API_RERANKER_FLASHRANK_CACHE_DIR), passed to flashrank's Ranker(cache_dir=).
    env.HINDSIGHT_API_RERANKER_FLASHRANK_CACHE_DIR = models ? models.flashrankCache : join(layout.hindsightHome, '.cache', 'flashrank')
    // tiktoken (cl100k_base, hindsight_api/engine/token_encoding.py) reads TIKTOKEN_CACHE_DIR, else $TMPDIR/data-gym-cache.
    env.TIKTOKEN_CACHE_DIR = models ? models.tiktokenCache : join(layout.hindsightHome, '.cache', 'tiktoken')
    // The engine's pg0 instance on the engine-picked port (hindsight_api/pg0.py parse_pg0_url: "pg0://<instance>:<port>"
    // -> pg0 start --name hindsight --port <port>): never pg0's own auto-pick, which may land on another postgres' port.
    if (opts.pg0Port !== undefined) env.HINDSIGHT_API_DATABASE_URL = `pg0://hindsight:${opts.pg0Port}`
    // The VPS starts its Postgres itself (server/memory-daemon.ts).
    if (opts.databaseUrl !== undefined) env.HINDSIGHT_API_DATABASE_URL = opts.databaseUrl
    // A copy of the memory (core/memhome): it answers, but takes up no work and changes no table by itself.
    if (opts.quiet) {
      env.HINDSIGHT_API_WORKER_ENABLED = 'false'
      env.HINDSIGHT_API_RUN_MIGRATIONS_ON_STARTUP = 'false'
      // Its housekeeping queues work even without a worker: rows only the copy would have, so no switch could go through.
      env.HINDSIGHT_API_CONSOLIDATION_RECONCILE_INTERVAL_SECONDS = '0'
      env.HINDSIGHT_API_MENTAL_MODEL_REFRESH_TICK_SECONDS = '0'
    }
    if (models) {
      env.HF_HUB_CACHE = models.hfHubCache
      env.HF_HUB_OFFLINE = '1'
      env.TRANSFORMERS_OFFLINE = '1'
    }
  }
  return env
}

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** `binDir/node`: the app's Electron in node mode stands in for `node` (spec §4 "Node is not in the pack"). */
export function writeNodeShim(layout: BuiltinLayout, execPath: string = process.execPath): string {
  const dir = assertBuiltinPath(layout.binDir, layout)
  fs.mkdirSync(dir, { recursive: true })
  const file = assertBuiltinPath(join(dir, 'node'), layout)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${shQuote(execPath)} "$@"\n`, { mode: 0o755 })
  fs.chmodSync(tmp, 0o755)
  fs.renameSync(tmp, file)
  return file
}
