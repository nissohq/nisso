import fs from 'node:fs'
import { join } from 'node:path'
import { nodeExec } from '../../core/exec'
import { memoryControl, type MemoryControl, type MemoryStep } from '../../core/memhome/control'
import { memoryEnd, type MemoryEnd } from '../../core/memhome/end'
import { modelAnswers } from '../../core/memhome/model'
import { Outbox } from '../../core/memhome/outbox'
import { sshCarry, vpsEndOverSsh } from '../../core/memhome/over-ssh'
import { memoryPg } from '../../core/memhome/pg'
import { outboxDir } from '../../core/memhome/runner'
import { readMemoryHome, removeMemoryHome, writeMemoryHome, type MemoryHome, type Side } from '../../core/memhome/state'
import { startTunnel, type Tunnel } from '../../core/memhome/tunnel'
import type { SshTarget, SshTransport } from '../../core/ssh/transport'
import type { MemoryHomeStatus } from '../../shared/homebase'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import type { BuiltinEngine } from '../engine/builtin'
import { readPackManifest } from '../engine/pack-manifest'
import { builtinLayout } from '../engine/paths'
import { readEngineState } from '../engine/state'

/** How often the two are looked after while all is well, and after a failure. */
const LOOK_MS = 5 * 60_000
const AGAIN_MS = 60_000
const FIRST_MS = 20_000
const FAILED_COPY_MS = 30 * 60_000

type MacEngine = Pick<BuiltinEngine, 'memoryHome' | 'status'>

/** This Mac's end: the app's own engine follows the state it writes. */
export function macMemoryEnd(o: { userData: string; engine: MacEngine }): MemoryEnd {
  const layout = builtinLayout(o.userData)
  const pg = memoryPg({ pg0Dir: layout.hindsightPg0, exec: nodeExec() })
  return memoryEnd(pg, {
    peerPostgres: async () => (await o.engine.memoryHome.ports()).peerPostgres,
    modelWorks: () => modelAnswers(layout),
    async info() {
      const id = readEngineState(layout).memory.active
      const m = id ? readPackManifest(layout.runtime(id)) : null
      if (!m?.hindsight) throw new LocalizedError('memhome.noDatabase')
      const st = fs.statfsSync(o.userData)
      return {
        state: readMemoryHome(o.userData),
        version: m.hindsight.version,
        schema: await pg.schema().catch(() => null),
        waiting: new Outbox(outboxDir(layout)).size(),
        freeBytes: st.bavail * st.bsize,
        databaseBytes: Number(await pg.sql('select pg_database_size(current_database())').catch(() => '0'))
      }
    },
    async configure() {
      if (await pg.configure()) await o.engine.memoryHome.restartDatabase()
    },
    async apply(s: MemoryHome | null) {
      if (s) writeMemoryHome(o.userData, s)
      else removeMemoryHome(o.userData)
      await o.engine.memoryHome.follow()
      // Hindsight that did not start is tried again by its supervisor; the state counts from here on.
      if (s && JSON.stringify(o.engine.memoryHome.status()?.applied) !== JSON.stringify(readMemoryHome(o.userData))) throw new LocalizedError('memhome.notReady')
    }
  })
}

export interface MemoryHomeService {
  status(): MemoryHomeStatus | null
  /** A VPS was added: it gets the memory, and becomes its home when `home` says so. */
  connect(home: Side): Promise<void>
  moveTo(to: Side): Promise<void>
  /** Without the present home, which cannot be reached: what it had not sent is lost (the owner was told). */
  takeOver(to: Side): Promise<void>
  /** Now, not at the next turn (also the owner's "Try again"). */
  look(): Promise<void>
  stop(): void
}

/** The memory on the two machines, looked after from the Mac: the tunnel, the copy, the switch. */
export function memoryHomeService(o: {
  userData: string
  engine: MacEngine
  hindsight: () => boolean
  ssh: SshTransport
  target: () => SshTarget | null
  onChange: (s: MemoryHomeStatus | null) => void
  /** Puts the memory's pack and service on a VPS that was added without them. */
  prepare?: () => Promise<void>
  /** Nothing may run beside it (a move, an import). */
  alone?: <T>(f: () => Promise<T>) => Promise<T>
  ends?: Record<Side, MemoryEnd>
  tunnel?: Tunnel
}): MemoryHomeService {
  let tunnel: Tunnel | null = null
  let step: MemoryStep | null = null
  let error: MemoryHomeStatus['error'] = null
  let link: { behindBytes: number; active: boolean } | null = null
  let running: Promise<void> | null = null
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let copyFailedAt = 0

  const target = (): SshTarget => {
    const t = o.target()
    if (!t) throw new LocalizedError('homebase.sshTarget')
    return t
  }
  const mac = o.ends?.mac ?? macMemoryEnd(o)
  const vps = o.ends?.vps ?? vpsEndOverSsh({ ssh: o.ssh, target })

  const status = (): MemoryHomeStatus | null => {
    if (!o.hindsight() || !o.target()) return null
    const s = readMemoryHome(o.userData)
    return { home: s?.home ?? null, held: s?.hold ?? false, connected: tunnel?.up() ?? false, step, waiting: o.engine.memoryHome.status()?.waiting ?? 0, behindBytes: link?.behindBytes ?? 0, error }
  }
  const changed = (): void => o.onChange(status())

  const openTunnel = (): Tunnel =>
    (tunnel ??=
      o.tunnel ??
      startTunnel({
        ssh: o.ssh,
        target: o.target,
        ports: () => o.engine.memoryHome.ports(),
        onChange: (up) => {
          changed()
          if (up) schedule(1_000)
        }
      }))

  const control = (): MemoryControl =>
    memoryControl({
      ends: { mac, vps },
      tunnel: () => openTunnel().ready(),
      carry: sshCarry({ ssh: o.ssh, target, localDir: join(builtinLayout(o.userData).root, 'hindsight', 'copy') }),
      onStep: (s) => {
        step = s === 'done' ? null : s
        changed()
      }
    })

  /** One thing at a time: a press waits for the look that is under way. */
  const once = async (f: () => Promise<void>): Promise<void> => {
    while (running) await running.catch(() => undefined)
    const p = (async () => {
      try {
        await f()
        error = null
      } catch (e) {
        const d = decodeError(e)
        error = d ? { code: d.code, params: d.params } : { code: 'memhome.failed', params: { reason: (e instanceof Error ? e.message : String(e)).slice(0, 200) } }
        throw e
      } finally {
        step = null
      }
    })()
    running = p
    try {
      await p
    } finally {
      if (running === p) running = null
      changed()
    }
  }
  const alone = <T>(f: () => Promise<T>): Promise<T> => (o.alone ? o.alone(f) : f())

  const lookNow = async (asked: boolean): Promise<void> => {
    if (!readMemoryHome(o.userData)) {
      // The VPS was told to wait for a copy that did not get there.
      if (!asked && Date.now() - copyFailedAt < FAILED_COPY_MS) return
      if (asked) await o.prepare?.()
      else if (!(await vps.info()).state) return
      try {
        await control().connect('mac')
      } catch (e) {
        copyFailedAt = Date.now()
        throw e
      }
      return
    }
    await openTunnel().ready()
    await control().heal()
    const home = readMemoryHome(o.userData)?.home === 'vps' ? vps : mac
    link = await home.link()
  }

  const schedule = (ms: number): void => {
    if (stopped) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      const ready = o.hindsight() && o.target() && ['running', 'degraded'].includes(o.engine.status())
      if (!ready || running) return schedule(AGAIN_MS)
      once(() => lookNow(false)).then(
        () => schedule(LOOK_MS),
        (e) => {
          console.error('Memory on two machines:', e instanceof Error ? e.message : e)
          schedule(AGAIN_MS)
        }
      )
    }, ms)
    timer.unref?.()
  }
  if (o.hindsight() && o.target() && readMemoryHome(o.userData)) openTunnel()
  schedule(FIRST_MS)

  return {
    status,
    connect: (home) =>
      once(async () => {
        if (!readMemoryHome(o.userData)) await control().connect('mac')
        else {
          await openTunnel().ready()
          await control().heal()
        }
        await control().moveTo(home)
        schedule(LOOK_MS)
      }),
    moveTo: (to) =>
      alone(() =>
        once(async () => {
          await openTunnel().ready()
          await control().heal()
          await control().moveTo(to)
        })
      ),
    takeOver: (to) =>
      alone(async () => {
        await once(() => control().takeOver(to))
        schedule(1_000)
      }),
    look: () => once(() => lookNow(true)),
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      tunnel?.stop()
      tunnel = null
    }
  }
}
