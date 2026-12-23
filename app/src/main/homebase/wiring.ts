// The Mac's real dependencies of Settings › Home (main/homebase/ipc.ts). Everything remote goes over the strict
// SSH transport to the VPS recorded in `<userData>/homebase/vps.json`; the real ~/.ssh/authorized_keys is used only
// through `defaultAuthorizedKeysPath`, here.
import { clearHomebaseItem, raiseHomebaseItem } from '../../core/homebase/items'
import { BrowserWindow } from 'electron'
import { AutoUpdate } from './auto-update'
import { OtherMachines } from './other-machines'
import { currentLanguage, currentOwnerName } from '../prefs'
import { VPS_USER } from '../../shared/legacy-names'
import os from 'node:os'
import { join } from 'node:path'
import webpush from 'web-push'
import { nodeExec } from '../../core/exec'
import { tunnelInstallerPath } from '../../core/hands/tunnel'
import { machineId } from '../../core/homebase/machine-id'
import { pushMovedNotice } from '../../core/homebase/moved-push'
import { expoSender } from '../mobile/expo-push'
import { reconcileWithPeer } from '../../core/homebase/start-plan'
import type { Exec } from '../../core/exec'
import { countAll, fileCounterSources } from '../../core/move/counters'
import { clearJournal, fileJournal, readJournal } from '../../core/move/journal-file'
import { localSide, type LocalMoveSide, type LocalSideOptions } from '../../core/move/local-side'
import { recoverMove, runMove, tellPeer } from '../../core/move/machine'
import { pg0Conn, pgToolsFromPack } from '../../core/move/pg'
import { remoteSide, sshTransfer } from '../../core/move/remote-side'
import { SSH_AGAIN_MS, sshShareDir, sshTransport, type SshTarget, type SshTransport } from '../../core/ssh/transport'
import { INSTALL_STEP_KEYS } from '../../core/vps/install-plan'
import { BRAIN_CLI } from '../../core/vps/units'
import { ownVps } from './own-vps'
import type { Peer } from '../../shared/homebase'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import { DEFAULT_RELAY_PORT, loadRelayConfig, relayProfile, saveRelayConfig } from '../browser/relay-config'
import { loadLock, serverMemoryPackFor, serverPackFor } from '../engine/lock'
import type { BuiltinEngine } from '../engine/builtin'
import { memoryHomeService, type MemoryHomeService } from './memory-home'
import { builtinLayout } from '../engine/paths'
import { ENGINE_RELEASE_PUBLIC_KEY } from '../engine/release-key'
import { engineFetch } from '../engine/test-build'
import { readEngineState } from '../engine/state'
import type { Engine } from '../engine/types'
import { defaultAuthorizedKeysPath, REMOTE_LOGIN_SETTINGS_URL, remoteLoginOn, tcpConnect } from '../hands/remote-login'
import { HindsightClient } from '../hindsight/client'
import { coreRunCli } from '../memory/sink'
import { diskMemoryBackend, nissoMoveTools } from '../../core/move/nisso'
import type { MemoryBackend } from '../../shared/engine'
import { DeviceStore } from '../mobile/devices'
import { loadOrCreateVapid, type SendPush } from '../mobile/push'
import { createTailscale, execFileExec } from '../mobile/tailscale'
import type { Services } from '../services'
import { StateFile } from '../state-file'
import QRCode from 'qrcode'
import { addVps, probeVps, readVpsTarget, rebuildVps, updateVps, withAltHost } from './add-vps'
import { readHostKey } from './host-key'
import { changeVpsAddress, publishVps, rechooseEdge, repairConnection, rotateSyncKey, type VpsRepairDeps } from './vps-repair'
import { vpsApi } from './vps-api'
import { forgetVpsSessions } from '../sync/vps-net'
import { electronHost } from '../host-electron'
import { applySeed, collectSeed, type SeedCounts, type SeedManifest } from '../../core/sync/seed'
import { listProfiles } from '../vault/service'
import { bootMacSync } from '../sync/boot'
import { currentMacSync } from '../sync/wiring'
import { ensureServerPack } from './server-pack'
import { frozenUntilRelaunch, macBrain } from './brain-control'
import { openExternalChecked } from '../ipc'
import { vpsClaude } from './vps-claude'
import { currentGuestView, ensureGuestView, resetGuestView } from './guest-window'
import { readHomeState } from '../../core/homebase/state'
import { homeMode, sharesBots, type PeerTransport } from '../../shared/homebase'
import { assertNoShares } from '../share-lock'
import { keptApart, type HomebaseIpcDeps } from './ipc'
import type { VpsToolsService } from '../mcp/vps-tools'
import { tellConversation } from '../chat/tell'
import { IPC } from '../../shared/ipc'
import { ensureVpsKey, findVpsKey, publicKeyOf } from './ssh-key'
import { setupEventText, VpsSetup } from './vps-setup'

const sendPush: SendPush = (sub, payload, opts) => webpush.sendNotification(sub, payload, opts)

export interface HomebaseWiringOptions {
  userData: string
  send: (ch: string, ...a: unknown[]) => void
  relaunch: () => void
  openExternal: (url: string) => Promise<void>
  conflict: () => boolean
  /** A local server pack dir for development (`out/server-pack`), used only when the lock pins no server pack. */
  packDir: string
}

/** The Mac's local move side over the built-in engine (pg0's port from pg0 itself, I5). */
function macLocalSide(o: Pick<LocalSideOptions, 'engine' | 'userData' | 'brain' | 'counters' | 'probes'> & { exec: Exec; memoryBackend?: () => MemoryBackend }): LocalMoveSide {
  const layout = builtinLayout(o.userData)
  const nisso = nissoMoveTools(coreRunCli(layout, 300_000))
  return localSide({
    ...o,
    // Task 31: Nisso memory moves as per-profile snapshots; Hindsight's database only in Hindsight mode.
    ...(o.memoryBackend ? { memory: { backend: o.memoryBackend, snapshot: nisso.snapshot } } : {}),
    pg: {
      dump: (x) => pgToolsFromPack(layout, readEngineState(layout), o.exec).dump(x),
      restore: (x) => pgToolsFromPack(layout, readEngineState(layout), o.exec).restore(x)
    },
    pgConn: () => pg0Conn(layout.hindsightPg0, process.env),
    tar: o.exec
  })
}

/** The start check's overall bound (I2 of the re-review): the window never waits longer for the VPS. */
export const START_CHECK_MS = 20_000

/**
 * The cross-machine start check (C1, I10), run before the start gate when a home.json and a VPS exist: an interrupted
 * move is resumed or rolled back from its journal, then the VPS's state decides with `resolve()`. Bounded by one
 * deadline: when it hits, the app starts from the local state (a journal past the switch means conflict), nothing
 * more is written by the late check, and `timedOut` lets the app show a notice.
 */
export async function homebaseStartCheck(o: {
  userData: string
  engine: Engine
  exec?: Exec
  ssh?: SshTransport
  deadlineMs?: number
}): Promise<{ conflict: boolean; timedOut: boolean }> {
  const t = readVpsTarget(o.userData)
  if (!t || o.engine.mode !== 'builtin') return { conflict: false, timedOut: false }
  const exec = o.exec ?? nodeExec()
  const ssh = o.ssh ?? withAltHost(sshTransport(exec, { share: sharedConnections(), again: SSH_AGAIN_MS }))
  const limit = o.deadlineMs ?? START_CHECK_MS
  const deadline = Date.now() + limit
  let expired = false
  const left = () => Math.max(1, deadline - Date.now())
  const late = (): never => {
    throw new LocalizedError('homebase.homeUnreachable')
  }
  const bounded: SshTransport = {
    run: async (tt, argv, stdin) => (expired ? late() : ssh.run(tt, argv, stdin, { timeoutMs: left() })),
    push: async (tt, a, b) => (expired ? late() : ssh.push(tt, a, b)),
    pull: async (tt, a, b) => (expired ? late() : ssh.pull(tt, a, b))
  }
  /** After the deadline no side does anything any more (the app has already started on its own plan). */
  const guard = <S extends object>(side: S): S =>
    Object.fromEntries(
      Object.entries(side).map(([k, v]) => [k, typeof v === 'function' ? (...a: unknown[]) => (expired ? Promise.reject(late()) : (v as (...x: unknown[]) => unknown)(...a)) : v])
    ) as S
  const remote = guard(remoteSide(bounded, t, BRAIN_CLI, { timeoutMs: left }))
  const stored = readJournal(o.userData)

  const work = async (): Promise<{ conflict: boolean }> => {
    let stuckAfterSwitch = false
    if (stored) {
      const fail = async (): Promise<never> => {
        throw new LocalizedError('homebase.moveFailed', { reason: 'recovery' })
      }
      const local = guard(
        macLocalSide({
          engine: o.engine,
          userData: o.userData,
          exec,
          // Nothing runs yet: the start plan decides what starts after this.
          brain: { stopTimers: () => undefined, startTimers: () => undefined, setReadOnly: () => undefined },
          counters: fail,
          probes: { chat: async () => false, hindsight: async () => false }
        })
      )
      const [source, target] = stored.localRole === 'source' ? [local, remote] : [remote, local]
      const r = await recoverMove(stored.journal, { source, target })
      if (r === 'stuck' || expired) stuckAfterSwitch = stored.journal.sourceWrote
      else clearJournal(o.userData)
    }
    const r = await reconcileWithPeer({
      userData: o.userData,
      askPeer: async () => {
        const out = await bounded.run(t, [BRAIN_CLI, 'homebase', 'show'])
        return out.code === 0 ? { state: JSON.parse(out.stdout || 'null') } : 'unreachable'
      },
      converge: (winner) => tellPeer(remote, winner, t.peerId),
      stillValid: () => !expired
    })
    return { conflict: r.conflict || stuckAfterSwitch }
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'timeout'>((done) => {
    timer = setTimeout(() => done('timeout'), limit)
  })
  const result = await Promise.race([work().catch((e) => {
    console.error('Homebase peer check failed:', e instanceof Error ? e.message : e)
    return { conflict: false }
  }), timeout])
  clearTimeout(timer)
  if (result === 'timeout') {
    expired = true
    // The local state decides (the gate turns a pending switch into a conflict); a journal past the switch too.
    return { conflict: !!stored?.journal.sourceWrote, timedOut: true }
  }
  return { ...result, timedOut: false }
}

let shareDir: string | null = null
/** One folder for the whole run of the app. */
const sharedConnections = (): string => (shareDir ??= sshShareDir())

/** Set up by chatting: the service over the form's own functions, and who may ask (the app MCP takes it from here). */
let vpsTools: VpsToolsService | null = null
export const currentVpsTools = (): VpsToolsService | null => vpsTools

function wireVpsSetup(s: Services, o: HomebaseWiringOptions, d: HomebaseIpcDeps, exec: Exec): VpsSetup {
  const key = { exec, dir: join(os.homedir(), '.ssh') }
  const turns = s.ownerTurns
  const setup = new VpsSetup({
    builtin: d.mode === 'builtin',
    hasVps: () => !!readHomeState(join(o.userData, 'homebase'))?.peers.some((p) => p.kind === 'vps'),
    hostKey: d.hostKey!,
    probeVps: d.probeVps!,
    addVps: d.addVps,
    findKey: () => findVpsKey(key),
    ensureKey: () => ensureVpsKey(key),
    publicKeyOf: (file) => publicKeyOf(file, exec),
    // The same list `seed` copies.
    bots: () => listProfiles(join(s.engine.home(), 'profiles')),
    screenInUse: () => turns?.screenInUse() ?? false,
    tell: (sessionId, event) => void tellConversation(s.chat, sessionId, setupEventText(event)),
    onChange: (st) => o.send(IPC.homebaseVpsSetupChanged, st)
  })
  vpsTools = turns ? { setup, turns } : null
  return setup
}

export function homebaseDeps(s: Services, o: HomebaseWiringOptions): HomebaseIpcDeps {
  const exec = nodeExec()
  const ssh = withAltHost(sshTransport(exec, { share: sharedConnections(), again: SSH_AGAIN_MS }))
  const layout = builtinLayout(o.userData)
  const target = (): SshTarget & { peerId: string } => {
    const t = readVpsTarget(o.userData)
    if (!t) throw new LocalizedError('homebase.sshTarget')
    return t
  }
  const asRoot = (t: SshTarget, argv: string[]): string[] => (t.user === 'root' ? argv : ['sudo', '-n', ...argv])
  const remoteRun = async (argv: string[], stdin?: string): Promise<string> => {
    const r = await ssh.run(target(), argv, stdin)
    if (r.code !== 0) throw new LocalizedError('homebase.remoteFailed', { code: r.code, reason: r.stderr.trim().slice(0, 300) })
    return r.stdout
  }
  const tailscaleDns = async (): Promise<string> => (await createTailscale(execFileExec()).status()).dnsName ?? os.hostname()
  const selfPeer = async (transport: PeerTransport = 'tailnet'): Promise<Peer> => {
    // Spec https pairing §8.2 (T10): nobody reaches this Mac over https (NAT), and no Tailscale is asked for.
    if (transport === 'https') return { id: machineId(o.userData), kind: 'mac', name: os.hostname(), transport: 'https', url: '', address: null }
    const dns = await tailscaleDns()
    return { id: machineId(o.userData), kind: 'mac', name: os.hostname(), tailnetName: dns, url: `https://${dns}` }
  }
  let side: LocalMoveSide | null = null
  let relaunchAfter = false
  const brain = macBrain(o.userData, { relaunchLater: () => void (relaunchAfter = true) })
  const local = (): LocalMoveSide => {
    const hs = new HindsightClient()
    const backend = diskMemoryBackend(join(o.userData, 'prefs.json'), (): MemoryBackend => s.prefs.get().engine.memory)
    const nisso = nissoMoveTools(coreRunCli(layout))
    side ??= macLocalSide({
      engine: s.engine,
      userData: o.userData,
      exec,
      memoryBackend: backend,
      // Own decision: the Mac relaunches after a move, a rollback that stopped its background, or a conflict choice,
      // so the start plan applies everywhere.
      brain,
      // I5: the files on disk (on a target: the restored ones), never the running app's in-memory stores.
      counters: () =>
        countAll({
          http: s.http,
          // Hindsight is not running outside Hindsight mode: its banks are not counted there.
          hindsight: { bankIds: async () => (backend() === 'hindsight' ? (await hs.banks()).banks.map((b) => b.id) : []), count: async (b) => (await hs.stats(b)).memories },
          ...fileCounterSources(o.userData),
          home: s.engine.home(),
          nisso: { count: nisso.count }
        }),
      probes: {
        chat: async () => (await s.connection.getState()).server === 'up',
        hindsight: () => hs.banks().then(() => true, () => false)
      }
    })
    return side
  }
  const cdpPort = () => loadRelayConfig(o.userData, DEFAULT_RELAY_PORT).port

  /** The pinned server pack for an arch, downloaded and verified into userData (spec 30 §1: not in the DMG). */
  const serverPack = async (arch: 'x64' | 'arm64') => {
    const ref = serverPackFor(loadLock(), arch)
    if (!ref) return { dir: o.packDir, file: `${VPS_USER}-server-${arch}.tar.zst` }
    let last = -1
    return ensureServerPack({
      userData: o.userData,
      ref,
      fetch: engineFetch(),
      publicKey: ENGINE_RELEASE_PUBLIC_KEY,
      onProgress: (r, t) => {
        const pct = t > 0 ? Math.floor((r / t) * 10) * 10 : 0
        if (pct !== last) console.log(`[homebase] server pack download ${pct}%`)
        last = pct
      }
    })
  }

  /** The Linux Hindsight pack: its own asset, only for a Mac that uses Hindsight. */
  const memoryPack = async (arch: 'x64' | 'arm64') => {
    const ref = serverMemoryPackFor(loadLock(), arch)
    return ref ? ensureServerPack({ userData: o.userData, ref, kind: 'memory-pack', fetch: engineFetch(), publicKey: ENGINE_RELEASE_PUBLIC_KEY }) : null
  }

  /** Spec 2026-12-12 §13.1: this Mac's shared set (every own bot; no runs) with Nisso memory snapshots. */
  const seed = async (out: string, opts: { botsToo: boolean } = { botsToo: true }): Promise<SeedManifest> => {
    const home = s.engine.home()
    const profiles = listProfiles(join(home, 'profiles'))
    const nisso = nissoMoveTools(coreRunCli(layout, 300_000))
    return collectSeed({ home, profiles: opts.botsToo ? profiles : [], out, snapshot: nisso.snapshot, nissoMemory: s.prefs.get().engine.memory === 'nisso' })
  }
  /** §13.1 reinstall, "keep the VPS's bots": laid down here; this Mac's differing files go to `sync/seed-backup-<stamp>`. */
  const applyHere = (dir: string): Promise<SeedCounts> =>
    applySeed({
      dir,
      home: s.engine.home(),
      backupDir: join(o.userData, 'sync', `seed-backup-${Date.now()}`),
      createProfile: async (name) => {
        const r = await s.engine.cli(['profile', 'create', name, '--no-alias', '--no-credentials'])
        if (r.code !== 0) throw new LocalizedError('engine.profileCreateFailed', { name })
      }
    })
  const sharedDeps = () => ({ box: electronHost().secretBox, seed, applyHere })

  /** The server parts in this app's lock; null: it has none (development). */
  const pins = (): string | null => {
    const lock = loadLock()
    const parts = (['x64', 'arm64'] as const).flatMap((a) => [serverPackFor(lock, a)?.sha256, serverMemoryPackFor(lock, a)?.sha256])
    return parts[0] || parts[2] ? parts.map((p) => p ?? '-').join(' ') : null
  }
  const packFile = new StateFile(join(o.userData, 'homebase', 'vps-pack.json'))
  const installedPack = (id: string): string | null => {
    const v = packFile.read<unknown>({}) as { vps?: unknown; pins?: unknown } | null
    return v?.vps === id && typeof v.pins === 'string' ? v.pins : null
  }
  const notePack = (): void => {
    const id = readVpsTarget(o.userData)?.peerId
    const p = pins()
    if (id && p) packFile.write({ vps: id, pins: p })
  }
  /** What installs, repairs or moves something on the VPS now. */
  let atWork = 0
  const working = async <T>(f: () => Promise<T>): Promise<T> => {
    atWork++
    try {
      return await f()
    } finally {
      atWork--
    }
  }

  let pushing: Promise<void> | null = null
  /** The owner asked for the update that waits for the bots: it waits no more. */
  let insist = false
  const pushPack = (idle?: () => Promise<boolean>): Promise<void> => {
    if (!idle) insist = true
    pushing ??= working(() => pushOnce(async () => insist || !idle || (await idle()))).finally(() => {
      pushing = null
      insist = false
    })
    return pushing
  }
  const pushOnce = async (idle: () => Promise<boolean>): Promise<void> => {
    const https = readHomeState(join(o.userData, 'homebase'))?.peers.find((p) => p.id === readVpsTarget(o.userData)?.peerId)?.transport === 'https'
    const login = https ? null : (await createTailscale(execFileExec()).status()).loginName
    await updateVps({
      ssh,
      userData: o.userData,
      appId: VPS_USER,
      pack: serverPack,
      memoryPack,
      memory: () => s.prefs.get().engine.memory,
      ownerLogin: () => {
        if (!login) throw new LocalizedError('homebase.sshTarget')
        return login
      },
      idle
    })
    notePack()
    // Its page is the new server's too.
    currentGuestView()?.reload()
  }
  /** The VPS's address or this Mac's key changed: every caller starts again with what is recorded now. */
  const afterVpsChange = (): void => {
    forgetVpsSessions()
    resetGuestView()
    bootMacSync(s, o.userData)?.start()
  }

  const alone = <T>(f: () => Promise<T>): Promise<T> => (s.importer ? s.importer.gate.move(f) : f())
  const memory: MemoryHomeService | null =
    s.engine.mode === 'builtin' && 'memoryHome' in s.engine
      ? memoryHomeService({
          userData: o.userData,
          engine: s.engine as BuiltinEngine,
          hindsight: () => s.prefs.get().engine.memory === 'hindsight',
          ssh,
          target: () => (sharesBots(readHomeState(join(o.userData, 'homebase'))) ? readVpsTarget(o.userData) : null),
          alone,
          prepare: () => pushPack(),
          onChange: (st) => o.send(IPC.homebaseMemoryChanged, st)
        })
      : null

  const askMachine = () => vpsApi({ userData: o.userData, box: electronHost().secretBox }).machine()
  const machines = new OtherMachines({
    vps: () => {
      const st = readHomeState(join(o.userData, 'homebase'))
      const id = readVpsTarget(o.userData)?.peerId
      return homeMode(st) === 'shared' && id && st?.peers.some((p) => p.id === id) ? { id } : null
    },
    ask: askMachine
  })
  const autoUpdate = new AutoUpdate({
    pins,
    installed: installedPack,
    // Its page would load again under the owner's hands.
    free: () => atWork - (pushing ? 1 : 0) === 0 && !memory?.status()?.step && !(currentGuestView()?.visible() && BrowserWindow.getFocusedWindow()),
    busy: async () => (await askMachine())?.busy ?? null,
    update: async (idle) => {
      await alone(() => pushPack(idle))
      await currentMacSync()?.poke()
    },
    tell: (failed) => void (failed ? raiseHomebaseItem(s.inbox, 'vpsUpdate') : clearHomebaseItem(s.inbox, 'vpsUpdate')),
    onChange: (st) => o.send(IPC.homebaseVpsUpdateChanged, st),
    log: (line) => console.log(`[homebase] ${line}`)
  })
  machines.on('look', (l) => void autoUpdate.look(l.id, l.state))
  machines.on('changed', (m) => o.send(IPC.othersInboxChanged, m))

  const deps = keptApart({
    mode: s.engine.mode,
    userData: o.userData,
    send: o.send,
    conflict: o.conflict,
    alone,
    ...(memory ? { memory } : {}),
    // safeStorage is ready only after the app is: the box is taken at the call.
    vpsApi: {
      pairingCode: () => vpsApi({ userData: o.userData, box: electronHost().secretBox }).pairingCode(),
      devices: () => vpsApi({ userData: o.userData, box: electronHost().secretBox }).devices(),
      revoke: (id) => vpsApi({ userData: o.userData, box: electronHost().secretBox }).revoke(id),
      log: (n) => vpsApi({ userData: o.userData, box: electronHost().secretBox }).log(n),
      machine: askMachine
    },
    ...(s.engine.mode === 'builtin' ? { machines, autoUpdate } : {}),
    guestOpen: (key) => {
      const st = readHomeState(join(o.userData, 'homebase'))
      if (homeMode(st) === 'shared') ensureGuestView(st?.peers.find((p) => p.kind === 'vps') ?? null)?.open(key)
    },
    qr: (text) => QRCode.toDataURL(text, { margin: 1, width: 320 }),
    repairVps: (x) => working(async () => {
      const d: VpsRepairDeps = {
        ssh,
        exec,
        userData: o.userData,
        appId: VPS_USER,
        box: electronHost().secretBox,
        self: { id: machineId(o.userData), name: os.hostname() },
        update: () => pushPack()
      }
      try {
        switch (x.action) {
          case 'connection':
            await repairConnection(d)
            return null
          case 'rotateKey':
            // Both machines hold the same values before the key changes: no older save can win afterwards.
            await currentMacSync()?.poke()
            await rotateSyncKey(d)
            return null
          case 'publish':
            return await publishVps({ publicHost: x.host, domain: x.domain }, d)
          case 'rechoose':
            return await rechooseEdge({ forwarded80: x.forwarded80 }, d)
          case 'address':
            return await changeVpsAddress(x.host, d)
        }
      } finally {
        // Also after a failure: what is recorded may already be new (a key rotated, the restart refused).
        afterVpsChange()
      }
    }),
    claude: vpsClaude({ ssh, target, openExternal: openExternalChecked }),
    own: ownVps({ ssh, target, asRoot, separate: () => !!readHomeState(join(o.userData, 'homebase'))?.separate }),
    guestView: (show, left) => {
      // Shared mode: the VPS's view may not exist yet (the VPS was added in this run of the app).
      const st = readHomeState(join(o.userData, 'homebase'))
      const vps = homeMode(st) === 'shared' ? (st?.peers.find((p) => p.kind === 'vps') ?? null) : null
      const g = show ? ensureGuestView(vps) : currentGuestView()
      if (show) g?.show(left)
      else g?.hide()
    },
    async move(to, allowOverwrite, onProgress) {
      // A share lives in this home's profiles and its state file: lent bots do not travel. Stopped shares count too.
      assertNoShares()
      const t = target()
      const self = machineId(o.userData)
      // Two machines: the move goes to this Mac or to the VPS in vps.json, nowhere else.
      if (to.id !== self && to.id !== t.peerId) throw new LocalizedError('homebase.moveFailed', { reason: to.id })
      const remote = remoteSide(ssh, t, BRAIN_CLI)
      const toSelf = to.id === self
      const [source, dest] = toSelf ? [remote, frozenUntilRelaunch(local(), brain)] : [local(), remote]
      const journal = fileJournal(o.userData, { to: to.id, localRole: toSelf ? 'target' : 'source' })
      const r = await runMove({ source, target: dest, transfer: sshTransfer(ssh, t, remote), allowOverwrite, onProgress, journal })
      if (r === 'moved' || relaunchAfter) setTimeout(o.relaunch, 3000)
      return r
    },
    async notifyMoved(to) {
      if (to.id === machineId(o.userData)) {
        const vapid = loadOrCreateVapid(new StateFile(join(o.userData, 'mobile-vapid.json')))
        if (vapid) await pushMovedNotice({ devices: new DeviceStore(new StateFile(join(o.userData, 'mobile-devices.json'))), vapid, send: sendPush, expo: expoSender() })
        return
      }
      await remoteRun([BRAIN_CLI, 'homebase', 'moved-push'])
    },
    async addVps(input, onStep) {
      const transport: PeerTransport = input.transport ?? (input.tailscaleAuthKey ? 'tailnet' : 'https')
      const self = await selfPeer(transport)
      let late: unknown = null
      const login = transport === 'tailnet' ? (await createTailscale(execFileExec()).status()).loginName : null
      await working(() => addVps(input, {
        ssh,
        exec,
        userData: o.userData,
        appId: VPS_USER,
        // The pinned release asset, downloaded and verified into userData (spec 30 §1: not in the DMG).
        pack: serverPack,
        memoryPack,
        selfPeer: () => self,
        memory: () => s.prefs.get().engine.memory,
        ownerLogin: () => {
          if (!login) throw new LocalizedError('homebase.sshTarget')
          return login
        },
        // Spec 2026-12-12: both machines run; the VPS is paired for the sync and seeded with this Mac's bots.
        shared: sharedDeps(),
        owner: () => ({ owner: currentOwnerName(), language: currentLanguage() }),
        onStep
      }).catch((e) => {
        // Spec https pairing §8.1: installed and paired, only the public address does not answer yet. The sync starts and
        // keeps trying; the owner still gets the message.
        if (!['homebase.edge.noCertYet', 'homebase.edge.unreachable'].includes(decodeError(e)?.code ?? '')) throw e
        late = e
      }))
      notePack()
      void machines.look()
      if (input.fresh) {
        if (late) throw late
        return
      }
      // The engine already runs here: the sync starts without a gate (the seed left every messaging bot with the Mac).
      bootMacSync(s, o.userData)?.start()
      if (memory && s.prefs.get().engine.memory === 'hindsight') {
        // The VPS is added whatever comes of this: the copy is tried again by itself, and Settings › Home shows it.
        onStep?.(INSTALL_STEP_KEYS.memory)
        await memory.connect(input.memoryHome === 'vps' ? 'vps' : 'mac').catch((e) => {
          console.error('Memory: the copy to the VPS failed:', e instanceof Error ? e.message : e)
          // Copied, but the VPS cannot be its home yet: that is another message.
          late ??= new LocalizedError(memory.status()?.home ? 'memhome.addedHomeMac' : 'memhome.addedWithout')
        })
      }
      if (late) throw late
    },
    hostKey: (host) => readHostKey(host, { exec, userData: o.userData }),
    probeVps: (input) => probeVps(input, { ssh, exec, userData: o.userData }),
    async updateVps() {
      await pushPack()
      void machines.look()
      await currentMacSync()?.poke()
    },
    async rebuildVps(keep) {
      await working(() => rebuildVps({ ssh, userData: o.userData, appId: VPS_USER, shared: sharedDeps(), selfId: machineId(o.userData), selfName: os.hostname(), keep }))
      forgetVpsSessions()
      bootMacSync(s, o.userData)?.start()
    },
    deleteResting: (path) => local().deleteResting({ path, confirm: true }),
    afterResolve: () => setTimeout(o.relaunch, 500),
    hands: {
      remoteLogin: () => remoteLoginOn(tcpConnect),
      authorizedKeysFile: defaultAuthorizedKeysPath,
      vpsPublicKey: async () => remoteRun(asRoot(target(), ['cat', `/home/${VPS_USER}/.ssh/hands.pub`])),
      cdpPort,
      async setRemoteBots(bots) {
        const cdp = cdpPort()
        const relay = loadRelayConfig(o.userData, DEFAULT_RELAY_PORT)
        const cdpSecretPaths: Record<string, string> = {}
        let created = false
        for (const b of bots) {
          const r = relayProfile(relay, b)
          created ||= r.created
          cdpSecretPaths[b] = `/cdp/${r.entry.secret}`
        }
        if (created) saveRelayConfig(o.userData, relay)
        const arg = {
          bots,
          macHost: await tailscaleDns(),
          macUser: os.userInfo().username,
          localCdpPort: cdp,
          cdpSecretPaths,
          // Same port number on both ends: the relay checks the Host header against its own port.
          forwards: [{ local: cdp, remote: cdp }]
        }
        const out = JSON.parse(await remoteRun([BRAIN_CLI, 'hands', 'set', JSON.stringify(arg)])) as { unit: string | null }
        const t = target()
        // I4: root writes the unit from its own fixed template and these parameters; the text above is never installed.
        const installer = tunnelInstallerPath(VPS_USER)
        if (out.unit) await remoteRun(asRoot(t, [installer, 'on', arg.macUser, arg.macHost, ...arg.forwards.map((f) => String(f.local))]))
        else await remoteRun(asRoot(t, [installer, 'off'])).catch(() => '')
      },
      remoteBots: async () => (JSON.parse(await remoteRun([BRAIN_CLI, 'hands', 'status'])) as { bots: string[] }).bots,
      openRemoteLoginSettings: () => o.openExternal(REMOTE_LOGIN_SETTINGS_URL)
    }
  })
  return { ...deps, setup: wireVpsSetup(s, o, deps, exec) }
}
