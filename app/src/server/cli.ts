import { BRAIN_CLI_NAME, SERVER_ENV } from '../shared/legacy-names'
import { join } from 'node:path'
import { readMachineId } from '../core/homebase/machine-id'
import { isHomeHere, readHomeState } from '../core/homebase/state'
import { builtinLayout } from '../main/engine/paths'
import type { MoveSide } from '../core/move/machine'
import type { SendPush } from '../main/mobile/push'
import type { HomeState } from '../shared/homebase'
import type { CronLock } from '../core/sync/cron-back-hold'

export interface CliIo {
  stdout: (s: string) => void
  stderr?: (s: string) => void
  env: NodeJS.ProcessEnv
  /** The whole stdin (secrets travel here, never in argv); default process.stdin. */
  stdin?: () => Promise<string>
}

function readStdin(): Promise<string> {
  return new Promise((done, fail) => {
    const chunks: Buffer[] = []
    process.stdin.on('data', (c: Buffer) => chunks.push(c))
    process.stdin.on('end', () => done(Buffer.concat(chunks).toString('utf8')))
    process.stdin.on('error', fail)
  })
}

const USAGE = [
  `usage: ${BRAIN_CLI_NAME} [command]`,
  '',
  '  serve            run the brain (default)',
  '  homebase show    print this machine\'s home.json as JSON (null when there is none)',
  '  homebase is-home exit 0 when this machine is the home (the VPS units\' ExecCondition), else 1',
  '  move <step>      one step of a move: info | scratch <name> | pause [waitMs] | resume | backup <dir> |',
  '                   verify-files <dir> | restore <dir> [--overwrite] | undo-restore <dir> | trial | stop-trial | pending <json> |',
  '                   commit | discard | state <json> | go-live | go-guest | rest <stamp>',
  '  homebase moved-push  tell every paired phone that the home has moved here',
  '  hands <op>       the Mac hands: set <json> | enable <json> | disable [<json bots>] | status',
  '  sync pair        pair the Mac for the sync (stdin: {"macId","token","key"})',
  '  sync seed <dir>  lay down the Mac\'s bots from a seed dir (once, when the VPS is added); prints the counts',
  '  edge status      the HTTPS edge: origin, mode, certificate notAfter, issuer and SPKI pin (a TLS connect to itself)',
  '  edge selfsign <host>  the self-signed certificate for the edge when no ACME challenge can reach this box',
  '  devices <op>     paired devices: add (stdin JSON, a Mac over SSH) | list | revoke <id> | revoke-all | pair-code',
  '  channels clean-files  remove the messaging channels from the bots\' files (the gateway unit\'s ExecStartPre); prints the count',
  '  memory run       the memory service (Postgres, Hindsight, the gate); the hindsight unit runs it',
  '  memory call <name>  one step of a copy or a switch (stdin: its argument as JSON) | drop-dir | expect-copy',
  '  own <op>         a VPS with a Nisso of its own, set up from the Mac: init | state | choices | key | use | device | poll |',
  '                   assistant | bot (stdin: the argument as JSON)',
  '  engine providers  lay the app\'s model providers into every bot\'s home (the engine unit\'s ExecStartPre)',
  '  cron hold-missed  hold the runs missed while away until the brain heard from the Mac (the gateway unit\'s ExecStartPre)',
  '',
  `environment: ${SERVER_ENV.DATA} (the data dir, required), ${SERVER_ENV.BRIDGE_PORT}, ${SERVER_ENV.MCP_PORT},`,
  `             ${SERVER_ENV.OWNER_LOGIN}, ${SERVER_ENV.STATIC_DIR}, ${SERVER_ENV.PUBLIC_ORIGINS}, ${SERVER_ENV.PUBLIC_PORT}`
].join('\n')

/** Waits for SIGTERM / SIGINT (systemd stop, Ctrl+C). */
function untilSignal(): Promise<void> {
  return new Promise((done) => {
    const on = () => {
      process.off('SIGTERM', on)
      process.off('SIGINT', on)
      done()
    }
    process.on('SIGTERM', on)
    process.on('SIGINT', on)
  })
}

export interface CliDeps {
  /** The move side over a data dir (default: the built-in engine, `server/move-side.ts`). */
  side?: (dataDir: string, env: NodeJS.ProcessEnv) => MoveSide
  /** The OS the hands patch checks (default `process.platform`; hands never run on the Mac). */
  platform?: NodeJS.Platform
  /** Web Push sender for `homebase moved-push` (default web-push). */
  send?: SendPush
  /** `sync seed`: how a missing bot is created (default the engine's `hermes profile create`). */
  seed?: { createProfile?: (name: string) => Promise<void> }
  /** `cron hold-missed`: the engine's cron lock of a bot (default util-linux flock, `server/flock.ts`). */
  cronLock?: CronLock
}

const parseState = (json: string | undefined): HomeState => JSON.parse(json ?? '') as HomeState

/** One `move <step>`, 1:1 onto the side; the result is printed as JSON (`null` for none). */
async function moveStep(side: MoveSide, step: string, args: string[]): Promise<{ ok: true; value: unknown } | { ok: false }> {
  const [a, b] = args
  const done = (value: unknown = null) => ({ ok: true as const, value })
  switch (step) {
    case 'info':
      return done(await side.info())
    case 'scratch':
      return done({ dir: await side.scratch(a ?? '') })
    case 'pause':
      await side.pause({ waitMs: a ? Number(a) : 0 })
      return done()
    case 'resume':
      await side.resume()
      return done()
    case 'backup':
      return a ? done(await side.backup(a)) : { ok: false }
    case 'verify-files':
      return a ? done(await side.verifyFiles(a)) : { ok: false }
    case 'restore':
      if (!a || (b !== undefined && b !== '--overwrite')) return { ok: false }
      await side.restore(a, { overwrite: b === '--overwrite' })
      return done()
    case 'undo-restore':
      if (!a) return { ok: false }
      await side.undoRestore(a)
      return done()
    case 'trial':
      return done(await side.trial())
    case 'stop-trial':
      await side.stopTrial()
      return done()
    case 'pending':
      await side.writePending(parseState(a))
      return done()
    case 'commit':
      return done(await side.commitPending())
    case 'discard':
      await side.discardPending()
      return done()
    case 'state':
      await side.writeState(parseState(a))
      return done()
    case 'go-live':
      await side.goLive()
      return done()
    case 'go-guest':
      await side.goGuest()
      return done()
    case 'rest':
      return a ? done({ path: await side.rest(a) }) : { ok: false }
    default:
      return { ok: false }
  }
}

/** The server CLI: JSON on stdout, errors on stderr, exit code 0 or 1. */
export async function main(argv: string[], io: CliIo, deps: CliDeps = {}): Promise<number> {
  const err = io.stderr ?? ((s: string) => void process.stderr.write(s))
  const fail = (msg: string): number => {
    err(`${msg}\n${USAGE}\n`)
    return 1
  }
  const [cmd = 'serve', sub, ...rest] = argv
  const data = io.env[SERVER_ENV.DATA]
  const known = cmd === 'serve' || cmd === 'homebase' || cmd === 'move' || cmd === 'hands' || cmd === 'sync' || cmd === 'devices' || cmd === 'edge' || cmd === 'channels' || cmd === 'cron' || cmd === 'memory' || cmd === 'engine' || cmd === 'own' || cmd === 'help' || cmd === '--help'
  if (!known) return fail(`unknown command: ${cmd}`)
  if (cmd === 'help' || cmd === '--help') {
    io.stdout(`${USAGE}\n`)
    return 0
  }
  if (!data) return fail(`${SERVER_ENV.DATA} is not set`)
  try {
    switch (cmd) {
      case 'homebase':
        if (sub === 'moved-push' && !rest.length) {
          const { pushMovedNotice } = await import('../core/homebase/moved-push')
          const { DeviceStore } = await import('../main/mobile/devices')
          const { loadOrCreateVapid } = await import('../main/mobile/push')
          const { expoSender } = await import('../main/mobile/expo-push')
          const { StateFile } = await import('../main/state-file')
          const vapid = loadOrCreateVapid(new StateFile(join(data, 'mobile-vapid.json')))
          if (!vapid) return fail('no VAPID keys')
          const send = deps.send ?? ((await import('web-push')).default.sendNotification as unknown as SendPush)
          const sent = await pushMovedNotice({ devices: new DeviceStore(new StateFile(join(data, 'mobile-devices.json'))), vapid, send, expo: expoSender() })
          io.stdout(`${JSON.stringify({ sent })}\n`)
          return 0
        }
        if (sub === 'is-home' && !rest.length) {
          const home = isHomeHere(join(data, 'homebase'), readMachineId(data))
          io.stdout(`${JSON.stringify(home)}\n`)
          return home ? 0 : 1
        }
        if (sub !== 'show' || rest.length) return fail(`unknown homebase command: ${sub ?? ''}`)
        io.stdout(`${JSON.stringify(readHomeState(join(data, 'homebase')))}\n`)
        return 0
      case 'move': {
        const side = deps.side ? deps.side(data, io.env) : (await import('./move-side')).defaultMoveSide(data, io.env)
        const r = await moveStep(side, sub ?? '', rest)
        if (!r.ok) return fail(`unknown or incomplete move command: ${[sub, ...rest].join(' ')}`)
        io.stdout(`${JSON.stringify(r.value)}\n`)
        return 0
      }
      case 'hands': {
        if (sub !== 'enable' && sub !== 'disable' && sub !== 'status' && sub !== 'set') return fail(`unknown hands command: ${sub ?? ''}`)
        const { handsCommand } = await import('./hands')
        const home = builtinLayout(data).home
        const engine = { mode: 'builtin' as const, home: () => home, profileDir: (p: string) => (p && p !== 'default' ? join(home, 'profiles', p) : home) }
        io.stdout(`${JSON.stringify(handsCommand({ dataDir: data, engine, env: io.env, platform: deps.platform ?? process.platform, appId: io.env[SERVER_ENV.APP_ID] || undefined }, sub, rest[0]))}\n`)
        return 0
      }
      case 'sync': {
        const { syncCommand } = await import('./sync')
        const r = await syncCommand({ dataDir: data, env: io.env, stdin: io.stdin ?? readStdin, seedDeps: deps.seed }, sub ?? '', rest)
        if (r === null) return fail(`unknown sync command: ${[sub, ...rest].join(' ')}`)
        io.stdout(`${JSON.stringify(r)}\n`)
        return 0
      }
      case 'edge': {
        const { edgeCommand } = await import('./edge')
        const r = await edgeCommand({ env: io.env }, sub ?? '', rest)
        if (r === null) return fail(`unknown edge command: ${[sub, ...rest].join(' ')}`)
        io.stdout(`${JSON.stringify(r)}\n`)
        return 0
      }
      case 'devices': {
        const { devicesCommand } = await import('./devices-cli')
        const r = await devicesCommand({ dataDir: data, stdin: io.stdin ?? readStdin }, sub ?? '', rest)
        if (r === null) return fail(`unknown devices command: ${[sub, ...rest].join(' ')}`)
        io.stdout(`${JSON.stringify(r)}\n`)
        return 0
      }
      case 'channels': {
        if (sub !== 'clean-files' || rest.length) return fail(`unknown channels command: ${[sub, ...rest].join(' ')}`)
        const { cleanupChannels } = await import('../core/channels-cleanup')
        // Only the file steps (no engine API before the gateway); the brain does the jobs and tells the owner.
        const r = await cleanupChannels({ home: builtinLayout(data).home, dataDir: data, cron: null, log: (m) => err(`${m}\n`) })
        io.stdout(`${JSON.stringify({ removed: r.removed })}\n`)
        return 0
      }
      case 'memory': {
        if (sub === 'run' && !rest.length) {
          const { runMemoryDaemon } = await import('./memory-daemon')
          const stop = untilSignal()
          const daemon = await runMemoryDaemon({ dataDir: data })
          io.stdout(`${JSON.stringify({ ok: true })}\n`)
          await stop
          await daemon.stop()
          return 0
        }
        const { memoryCommand } = await import('./memory-cli')
        const r = await memoryCommand({ dataDir: data, stdin: io.stdin ?? readStdin }, sub ?? '', rest)
        if (r === null) return fail(`unknown memory command: ${[sub, ...rest].join(' ')}`)
        io.stdout(`${JSON.stringify(r.value)}\n`)
        return 0
      }
      case 'own': {
        const { ownCommand } = await import('./own-cli')
        const r = await ownCommand({ dataDir: data, env: io.env, stdin: io.stdin ?? readStdin }, sub ?? '', rest)
        if (r === null) return fail(`unknown own command: ${[sub, ...rest].join(' ')}`)
        io.stdout(`${JSON.stringify(r)}\n`)
        return 0
      }
      case 'engine': {
        if (sub !== 'providers' || rest.length) return fail(`unknown engine command: ${[sub, ...rest].join(' ')}`)
        const { ensureProviderPlugins } = await import('../main/engine/provider-plugins')
        const { providerPluginsDir } = await import('./provider-plugins')
        io.stdout(`${JSON.stringify({ written: ensureProviderPlugins(builtinLayout(data), providerPluginsDir()) })}\n`)
        return 0
      }
      case 'cron': {
        if (sub !== 'hold-missed' || rest.length) return fail(`unknown cron command: ${[sub, ...rest].join(' ')}`)
        const { holdMissedAtStart } = await import('../core/sync/cron-back-hold')
        const { localHomeOf } = await import('../core/sync/cron-sync')
        const { SYNC_DIR } = await import('../core/sync/hub-store')
        const { listProfiles } = await import('../main/vault/service')
        const { cronSyncOn } = await import('./cron-sync-on')
        const fs = await import('node:fs')
        // Holds only where the two machines sync (as `hubSide` runs the cron sync): nobody else could have offered the run.
        const syncing = cronSyncOn(data)
        // N-R7: when the brain last saved its sync state (a stale hold is released only after that: its homes are current).
        let stateSavedAt: number | null = null
        try {
          stateSavedAt = fs.statSync(join(data, SYNC_DIR, 'cron-state.json')).mtimeMs
        } catch {
          stateSavedAt = null
        }
        const home = builtinLayout(data).home
        const lock = deps.cronLock ?? (await import('./flock')).cronFlock
        // Not syncing: nothing is held, but a hold left from when it was is resumed (no lock wait: profiles: none then).
        const r = await holdMissedAtStart({ home, profiles: listProfiles(join(home, 'profiles')), now: Date.now(), lock, log: (m) => err(`${m}\n`), homeOf: localHomeOf(join(data, SYNC_DIR), 'vps'), stateSavedAt, ...(syncing ? {} : { holdNone: true }) })
        io.stdout(`${JSON.stringify(r)}\n`)
        return 0
      }
      case 'serve': {
        if (sub !== undefined) return fail(`serve takes no arguments`)
        const { startServer } = await import('./index')
        const server = await startServer({ dataDir: data, env: io.env })
        io.stdout(`${JSON.stringify({ ok: true, ports: server.ports, plan: server.plan })}\n`)
        await untilSignal()
        await server.stop()
        return 0
      }
    }
  } catch (e) {
    err(`${e instanceof Error ? e.message : String(e)}\n`)
    return 1
  }
  return fail(`unknown command: ${cmd}`)
}
