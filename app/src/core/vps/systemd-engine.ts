import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import type { Exec } from '../exec'
import { childEnv } from '../../main/engine/env'
import { applyEnginePolicy } from '../../main/engine/builtin-config'
import { readPackManifest } from '../../main/engine/pack-manifest'
import type { BuiltinLayout } from '../../main/engine/paths'
import { readEngineState } from '../../main/engine/state'
import type { CliResult, Engine, EngineStatus, EngineVersion } from '../../main/engine/types'
import type { MemoryBackend } from '../../shared/engine'
import { LocalizedError } from '../../shared/i18n/errors'
import { engineSystemctl, VPS_PORTS } from './units'

/**
 * The VPS engine: the same built-in layout, but systemd supervises it (`<appId>-engine` with its gateway, and
 * `<appId>-hindsight`). The brain only asks systemd through the sudoers drop-in's exact commands.
 */
export function systemdEngine(o: { layout: BuiltinLayout; exec: Exec; appId: string; memoryBackend?: () => MemoryBackend; packDir?: string }): Engine {
  const { layout, exec, appId } = o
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

  return {
    mode: 'builtin',
    owned: true,
    home: () => layout.home,
    profileDir: (p) => (p && p !== 'default' ? join(layout.home, 'profiles', p) : layout.home),
    baseUrl: async () => `http://127.0.0.1:${ports().serve ?? VPS_PORTS.serve}`,
    hindsight: async (profile = 'default') => ({ apiUrl: `http://127.0.0.1:${ports().hindsight ?? VPS_PORTS.hindsight}`, bankId: `${profile}-default` }),
    status: () => status,
    statusDetail: () => null,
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
        hindsightPack: readEngineState(layout).memory.active !== null || o.memoryBackend?.() === 'hindsight'
      })
      // The gateway unit has its own ExecCondition (home only); a move's trial leaves it out entirely (spec §4.6).
      await systemctl(opts.gateway === false ? cmd().startCore : cmd().start)
      set('running')
    },
    async stop() {
      await systemctl(cmd().stop)
      set('stopped')
    },
    async restartBackend() {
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
    async cli(args: string[], opts: { cwd?: string } = {}): Promise<CliResult> {
      const { dir, hermes } = corePack()
      return exec(join(dir, hermes.entry), args, { env: childEnv('engine', layout), cwd: opts.cwd ?? layout.home })
    }
  }
}
