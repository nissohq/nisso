import { browserExecutable } from './browser'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { dirname, join } from 'node:path'
import type { Exec } from '../exec'
import { childEnv } from '../../main/engine/env'
import { applyEnginePolicy } from '../../main/engine/builtin-config'
import { ensureProviderPlugins } from '../../main/engine/provider-plugins'
import { readPackManifest } from '../../main/engine/pack-manifest'
import { SERVE_TOKEN_ENV, type ServeAuth } from '../../main/engine/builtin'
import type { BuiltinLayout } from '../../main/engine/paths'
import { readEngineState } from '../../main/engine/state'
import type { CliResult, Engine, EngineStatus, EngineVersion } from '../../main/engine/types'
import type { MemoryBackend } from '../../shared/engine'
import { LocalizedError } from '../../shared/i18n/errors'
import { engineSystemctl, SERVE_TOKEN_FILE, VPS_PORTS } from './units'

const TOKEN_LINE = new RegExp(`^${SERVE_TOKEN_ENV}=([0-9a-f]{64})\\s*$`, 'm')

const tokenFileOf = (layout: BuiltinLayout): string => join(layout.root, SERVE_TOKEN_FILE)

function readServeToken(file: string): string | null {
  try {
    return TOKEN_LINE.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? null
  } catch {
    return null
  }
}

function writeServeToken(file: string, t: string): void {
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, `${SERVE_TOKEN_ENV}=${t}\n`, { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (e) {
    fs.rmSync(tmp, { force: true })
    throw e
  }
}

/**
 * B1: serve's token on the VPS, the engine unit's EnvironmentFile (`VPS_PATHS.serveToken`). The install writes it; when
 * it is missing or broken the brain writes a new one (0600) before it starts the engine, so both agree.
 */
export function vpsServeToken(layout: BuiltinLayout): string {
  const file = tokenFileOf(layout)
  const t = readServeToken(file)
  if (t) return t
  const fresh = randomBytes(32).toString('hex')
  writeServeToken(file, fresh)
  return fresh
}

/**
 * The VPS engine: the same built-in layout, but systemd supervises it (`<appId>-engine` with its gateway, and
 * `<appId>-hindsight`). The brain only asks systemd through the sudoers drop-in's exact commands.
 */
export function systemdEngine(o: { layout: BuiltinLayout; exec: Exec; appId: string; memoryBackend?: () => MemoryBackend; packDir?: string; providerPluginsDir?: string }): Engine & { serveAuth(): ServeAuth } {
  const { layout, exec, appId } = o
  /** The Claude subscription's provider, in one bot's home or in all of them (as the Mac's built-in engine does). */
  const providers = (profile?: string): void => {
    if (o.providerPluginsDir) ensureProviderPlugins(layout, o.providerPluginsDir, profile === undefined ? {} : { profile })
  }
  const events = new EventEmitter()
  let status: EngineStatus = 'stopped'
  const set = (s: EngineStatus) => {
    if (s === status) return
    status = s
    events.emit('status', s)
  }
  const systemctl = async (argv: string[]): Promise<void> => {
    const r = await exec('sudo', ['-n', ...argv])
    if (r.code !== 0) {
      set('degraded')
      throw new LocalizedError('homebase.engineCli', { step: argv[1], code: r.code })
    }
  }
  // The Hindsight unit is asked for only in Hindsight mode (read per call: a backend switch takes effect at once).
  let forceHindsight = false
  const cmd = () => engineSystemctl(appId, { hindsight: o.memoryBackend?.() === 'hindsight' || forceHindsight })
  const corePack = () => {
    const s = readEngineState(layout)
    // The VPS runs the server pack's engine-pack dir; a runtime pack (state) wins when there is one.
    if (!s.core.active && !o.packDir) throw new LocalizedError('engine.packInvalid')
    const dir = s.core.active ? layout.runtime(s.core.active) : (o.packDir as string)
    const m = readPackManifest(dir)
    if (m.kind !== 'core' || !m.hermes) throw new LocalizedError('engine.packInvalid')
    return { dir, hermes: m.hermes }
  }
  const ports = () => readEngineState(layout).ports
  let token: string | null = null
  const currentToken = (): string => (token ??= vpsServeToken(layout))
  const serveAuth = (): ServeAuth => ({ token: currentToken() })
  /** Review M1: before every start or restart the file holds the token this brain uses (deleted or changed meanwhile). */
  const ensureToken = (): void => {
    const t = currentToken()
    const file = tokenFileOf(layout)
    if (readServeToken(file) !== t) writeServeToken(file, t)
  }

  return {
    mode: 'builtin',
    owned: true,
    home: () => layout.home,
    profileDir: (p) => (p && p !== 'default' ? join(layout.home, 'profiles', p) : layout.home),
    baseUrl: async () => `http://127.0.0.1:${ports().serve ?? VPS_PORTS.serve}`,
    hindsight: async (profile = 'default') => ({ apiUrl: `http://127.0.0.1:${ports().hindsight ?? VPS_PORTS.hindsight}`, bankId: `${profile}-default` }),
    status: () => status,
    statusDetail: () => null,
    serveAuth,
    ensureProfilePlugins: providers,
    on(_ev, cb) {
      events.on('status', cb)
      return () => events.off('status', cb)
    },
    async start(opts = {}) {
      // Review I2: a move restoring a Hindsight database starts the Hindsight unit for this run.
      forceHindsight = opts.hindsight === true
      set('starting')
      // Review I1: the managed scope and the side-task pins, as the built-in engine writes them before its children.
      const plugins = (() => {
        try {
          return readPackManifest(corePack().dir).plugins ?? {}
        } catch {
          return {}
        }
      })()
      applyEnginePolicy(layout, {
        backend: o.memoryBackend?.() ?? 'nisso',
        nissoPlugin: !!plugins.nissoMemory,
        hindsightPlugin: !!plugins.hindsight,
        hindsightPack: readEngineState(layout).memory.active !== null || o.memoryBackend?.() === 'hindsight',
        browser: fs.existsSync(browserExecutable(appId)) ? browserExecutable(appId) : null
      })
      providers()
      // B1: the unit reads the token file; it is there before serve starts.
      ensureToken()
      // The gateway unit has its own ExecCondition (home only); a move's trial leaves it out entirely (spec §4.6).
      await systemctl(opts.gateway === false ? cmd().startCore : cmd().start)
      set('running')
    },
    async stop() {
      await systemctl(cmd().stop)
      set('stopped')
    },
    async restartBackend() {
      ensureToken()
      await systemctl(cmd().restart)
      set('running')
    },
    async version(): Promise<EngineVersion> {
      try {
        return { engine: corePack().hermes.version, hindsight: null }
      } catch {
        return { engine: 'unknown', hindsight: null }
      }
    },
    cliCommand() {
      try {
        const { dir, hermes } = corePack()
        const env = Object.fromEntries(Object.entries(childEnv('engine', layout)).filter((e): e is [string, string] => typeof e[1] === 'string'))
        return { file: join(dir, hermes.entry), env, cwd: layout.home }
      } catch {
        return null
      }
    },
    async cli(args: string[], opts: { cwd?: string } = {}): Promise<CliResult> {
      const { dir, hermes } = corePack()
      const r = await exec(join(dir, hermes.entry), args, { env: childEnv('engine', layout), cwd: opts.cwd ?? layout.home })
      // A bot that has just come over from the Mac: its engine home starts without the app's providers.
      if (r.code === 0 && args[0] === 'profile' && args[1] === 'create' && args[2]) providers(args[2])
      return r
    }
  }
}
