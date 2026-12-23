import type { OwnVps } from './own-vps'
import type { OtherMachines } from './other-machines'
import { HANDS_KEY_MARKER } from '../../shared/legacy-names'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { addHandsLine, handsLine, removeHandsLine, upgradeHandsLine } from '../../core/hands/authorized-keys'
import { discardPending, readHomeStateDetailed, readLastGood, resetCorruptToSelf, roleOf, writeHomeState } from '../../core/homebase/state'
import { findResting } from '../../core/move/local-side'
import { machineId, readMachineId } from '../../core/homebase/machine-id'
import type { EngineMode } from '../../shared/engine'
import { homeMode, peerHostLabel, type AddVpsInput, type HandsStatus, type HomebaseInfo, type MemoryHomeStatus, type Peer, type VpsAddressResult, type VpsEdgeInfo, type VpsHostKey, type VpsProbeResult, type VpsRepairInput, type VpsSetupState, type VpsUpdateStatus } from '../../shared/homebase'
import { challengeForwardSnippets } from '../../core/vps/edge'
import type { VpsClaude } from './vps-claude'
import type { VpsApi } from './vps-api'
import type { VpsSetup } from './vps-setup'
import type { MemoryHomeService } from './memory-home'
import { pingVps, type PingState } from '../../core/auth/ping'
import { LocalizedError } from '../../shared/i18n/errors'
import { IPC } from '../../shared/ipc'
import type { MoveProgress } from '../../shared/move'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handlers = Record<string, (...args: any[]) => unknown>

export interface HandsDeps {
  /** Read-only probe of the Mac's sshd (127.0.0.1:22). */
  remoteLogin: () => Promise<boolean>
  /** The real `~/.ssh/authorized_keys` only in the app's wiring (`defaultAuthorizedKeysPath`); tests pass a temp file. */
  authorizedKeysFile: () => string
  /** The VPS hands key's public half (`~VPS_USER/.ssh/hands.pub`). */
  vpsPublicKey: () => Promise<string>
  /** The Mac's loopback browser relay (the only `permitopen` target). */
  cdpPort: () => number
  /** Exactly these bots work with the Mac's hands on the VPS (profile patch + tunnel unit). */
  setRemoteBots: (bots: string[]) => Promise<void>
  remoteBots: () => Promise<string[]>
  openRemoteLoginSettings: () => Promise<void>
}

export interface HomebaseIpcDeps {
  mode: EngineMode
  userData: string
  send: (ch: string, ...a: unknown[]) => void
  /** Runs the move to `to` (Task 7's state machine over the local and remote sides). */
  move: (to: Peer, allowOverwrite: boolean, onProgress: (p: MoveProgress) => void) => Promise<'moved' | 'rolledBack'>
  /** Runs a move, or what `keptApart` names, with nothing else that it must not run alongside; rejects when it cannot now. */
  alone?: <T>(move: () => Promise<T>) => Promise<T>
  /** After 'moved': the new home's pusher tells every paired phone ("The home has moved"). */
  notifyMoved: (to: Peer) => Promise<void>
  addVps: (o: AddVpsInput, onStep?: (labelKey: string) => void) => Promise<void>
  /** Set up by chatting: the bot's proposal, the owner's presses, and the one running install (the form's too). */
  setup?: VpsSetup
  /** Spec https pairing §7.2: the read-only look before an https install (nothing changes on the VPS). */
  probeVps?: (o: Pick<AddVpsInput, 'host' | 'user' | 'keyFile' | 'domain' | 'hostKey'>) => Promise<VpsProbeResult>
  hostKey?: (host: string) => Promise<VpsHostKey>
  /** Spec https pairing phase 3: this Mac's calls to the VPS's `/api/auth/*`, and the pairing link as a QR image. */
  vpsApi?: VpsApi
  qr?: (text: string) => Promise<string>
  /** Phase 4: the repairs over SSH (vps-repair.ts). */
  repairVps?: (o: VpsRepairInput) => Promise<VpsAddressResult | null>
  /** Spec 2026-12-12 §12: push the matching server pack to the VPS and restart it. */
  updateVps?: () => Promise<void>
  /** That by itself, and what the VPS says of itself; absent for an external engine. */
  autoUpdate?: { status(): VpsUpdateStatus }
  machines?: OtherMachines
  /** The Hindsight memory on both machines (memory-home.ts); absent for an external engine. */
  memory?: Pick<MemoryHomeService, 'status' | 'moveTo' | 'takeOver' | 'look' | 'stop'>
  /** §10.1: pair and seed the VPS again from this Mac (the repair action). */
  rebuildVps?: (keep: 'mac' | 'vps') => Promise<void>
  /** The local side's confirmed deletion (Task 8). */
  deleteResting: (path: string) => Promise<void>
  /** After a conflict is resolved (the app relaunches so the new start plan applies). */
  afterResolve: () => void
  /** A guest Mac's home view (absent when this Mac is not a guest). */
  guestView?: (show: boolean, left?: number) => void
  guestOpen?: (key: string) => void
  /** The VPS's own Claude sign-in; absent for an external engine. */
  claude?: VpsClaude
  own?: OwnVps
  /** The start gate saw two homes. */
  conflict?: () => boolean
  hands: HandsDeps
  now?: () => number
  /** The machine switcher's status: does this https origin answer at all (any HTTP status)? Default: one GET. */
  reachable?: (origin: string) => Promise<boolean>
  /** Spec https pairing D33: the same for a peer on a public address: `/api/ping` must carry its id (and its pin). */
  ping?: (origin: string, o: { expectId: string; pin?: string | null }) => Promise<PingState>
}

/** Everything besides a move that must run `alone`: these copy the bots as they are now, or need both machines in step. */
export function keptApart(d: HomebaseIpcDeps): HomebaseIpcDeps {
  const { alone, addVps, rebuildVps, repairVps } = d
  if (!alone) return d
  return {
    ...d,
    addVps: (...a) => alone(() => addVps(...a)),
    ...(rebuildVps ? { rebuildVps: (keep) => alone(() => rebuildVps(keep)) } : {}),
    ...(repairVps ? { repairVps: (o) => (o.action === 'rotateKey' ? alone(() => repairVps(o)) : repairVps(o)) } : {})
  }
}

const PROBE_MS = 5000

/** Any HTTP answer from `<origin>/api/home` counts (401 included): only a network error or the timeout is "down". */
export async function answers(origin: string, timeoutMs = PROBE_MS): Promise<boolean> {
  try {
    await fetch(`${origin}/api/home`, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
    return true
  } catch {
    return false
  }
}

const BOT = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/
const MARKER = ` ${HANDS_KEY_MARKER}`

/** The renderer's request, field by field (hosts are checked again where they are used). */
function repairInput(o: unknown): VpsRepairInput {
  const x = (o && typeof o === 'object' ? o : {}) as Record<string, unknown>
  const text = (v: unknown): string => (typeof v === 'string' ? v.trim().slice(0, 253) : '')
  switch (x.action) {
    case 'connection':
    case 'rotateKey':
      return { action: x.action }
    case 'publish':
      return { action: 'publish', ...(text(x.host) ? { host: text(x.host) } : {}), ...(text(x.domain) ? { domain: text(x.domain) } : {}) }
    case 'rechoose':
      return { action: 'rechoose', forwarded80: x.forwarded80 === true }
    case 'address':
      return { action: 'address', host: text(x.host) }
  }
  throw new LocalizedError('common.unavailableDot')
}

/** Settings › Home. Every write method refuses external mode before any I/O. */
export function homebaseHandlers(d: HomebaseIpcDeps): Handlers {
  const dir = join(d.userData, 'homebase')
  const now = d.now ?? Date.now
  let moving: MoveProgress | null = null
  let running = false
  let repairing = false

  const builtinOnly = (): void => {
    if (d.mode !== 'builtin') throw new LocalizedError('homebase.externalRefused')
  }
  const claude = (): VpsClaude => {
    builtinOnly()
    if (!d.claude) throw new LocalizedError('homebase.sshTarget')
    return d.claude
  }
  const api = (): VpsApi => {
    builtinOnly()
    if (!d.vpsApi) throw new LocalizedError('sync.notPaired')
    return d.vpsApi
  }
  const setup = (): VpsSetup => {
    builtinOnly()
    if (!d.setup) throw new LocalizedError('common.unavailableDot')
    return d.setup
  }
  const state = () => readHomeStateDetailed(dir).state
  const peerOf = (id: unknown): Peer => {
    const p = state()?.peers.find((x) => x.id === id)
    if (!p) throw new LocalizedError('homebase.moveFailed', { reason: String(id) })
    return p
  }
  /** The hands are for a VPS's bots: a VPS home (move mode) or any paired VPS (shared mode). */
  const vpsWantsHands = (s: ReturnType<typeof state>): boolean =>
    !!s && !s.separate && (homeMode(s) === 'shared' ? s.peers.some((p) => p.kind === 'vps') : s.peers.find((p) => p.id === s.home)?.kind === 'vps')
  const vpsHomeId = (): string => {
    const s = state()
    if (!s || !vpsWantsHands(s)) throw new LocalizedError('homebase.handsNeedVps')
    return s.homeId
  }

  async function info(): Promise<HomebaseInfo> {
    const empty: HomebaseInfo = { mode: d.mode, role: null, home: null, self: null, peers: [], resting: null, moving: null, corrupt: false, homeMode: null }
    if (d.mode !== 'builtin') return empty
    const detail = readHomeStateDetailed(dir)
    const r = findResting(d.userData)[0]
    const resting = r ? { path: r.path, since: r.at } : null
    if (!detail.state) {
      // A corrupt file: the last good copy still names the peers (read only; nothing is picked from it).
      const last = detail.corrupt ? readLastGood(dir) : null
      return { ...empty, role: detail.corrupt ? 'conflict' : 'home', corrupt: detail.corrupt, peers: last?.peers ?? [], resting, moving }
    }
    const s = detail.state
    const selfId = readMachineId(d.userData)
    return {
      ...empty,
      role: d.conflict?.() ? 'conflict' : selfId ? roleOf(s, selfId) : 'guest',
      home: s.peers.find((p) => p.id === s.home) ?? null,
      self: s.peers.find((p) => p.id === selfId) ?? null,
      peers: s.peers,
      resting,
      moving,
      homeMode: homeMode(s),
      separate: !!s.separate
    }
  }

  async function handsStatus(): Promise<HandsStatus> {
    if (d.mode !== 'builtin') return { remoteLogin: false, enabled: false, bots: [] }
    const s = state()
    const remoteLogin = await d.hands.remoteLogin().catch(() => false)
    let enabled = false
    if (s) {
      try {
        enabled = fs.readFileSync(d.hands.authorizedKeysFile(), 'utf8').split('\n').some((l) => l.endsWith(`${MARKER}${s.homeId}`))
      } catch {
        enabled = false
      }
    }
    const bots = vpsWantsHands(s) ? await d.hands.remoteBots().catch(() => []) : []
    return { remoteLogin, enabled, bots }
  }

  // App start: a key line of 0.4.0 let the VPS open a shell here; it becomes tunnel-only before anything else.
  if (d.mode === 'builtin') {
    try {
      const homeId = state()?.homeId
      if (homeId) upgradeHandsLine(d.hands.authorizedKeysFile(), homeId)
    } catch (e) {
      console.error('Hands key upgrade failed:', e instanceof Error ? e.message : e)
    }
  }

  return {
    [IPC.homebaseInfo]: () => info(),
    [IPC.homebaseAddVps]: async (o: AddVpsInput) => {
      builtinOnly()
      if (!o || typeof o !== 'object') throw new LocalizedError('homebase.sshTarget')
      const input: AddVpsInput = {
        host: String(o.host ?? ''),
        user: String(o.user ?? ''),
        keyFile: String(o.keyFile ?? ''),
        name: String(o.name ?? ''),
        ...(o.transport === 'https' || o.transport === 'tailnet' ? { transport: o.transport } : {}),
        // The auth key only where it is used; the domain only for https.
        ...(o.transport !== 'https' && o.tailscaleAuthKey ? { tailscaleAuthKey: String(o.tailscaleAuthKey) } : {}),
        ...(o.transport !== 'tailnet' && o.domain ? { domain: String(o.domain) } : {}),
        ...(o.keep === 'mac' || o.keep === 'vps' ? { keep: o.keep } : {}),
        ...(o.hostKey ? { hostKey: String(o.hostKey) } : {}),
        ...(o.fresh === true ? { fresh: true } : {}),
        ...(o.fresh !== true && (o.memoryHome === 'vps' || o.memoryHome === 'mac') ? { memoryHome: o.memoryHome } : {})
      }
      if (!d.setup) return d.addVps(input)
      d.setup.refuseBotPress()
      await d.setup.install(input)
    },
    // The owner's presses on the card. Only the Mac window reaches these (REMOTE_POLICY 'denied', no MCP tool).
    [IPC.homebaseVpsSetup]: (): VpsSetupState => (d.mode === 'builtin' && d.setup ? d.setup.state() : { request: null, installing: null }),
    [IPC.homebaseVpsSetupConfirm]: async (shown: unknown) => setup().confirm(shown),
    [IPC.homebaseVpsSetupStart]: async (shown: unknown, keep: unknown, fresh: unknown) => setup().start(shown, keep, fresh),
    [IPC.homebaseVpsSetupCancel]: async (id: unknown) => setup().cancel(id),
    [IPC.homebaseVpsHostKey]: async (host: unknown) => {
      builtinOnly()
      if (typeof host !== 'string' || !d.hostKey) throw new LocalizedError('homebase.sshTarget')
      return d.hostKey(host)
    },
    [IPC.homebaseProbeVps]: async (o: AddVpsInput) => {
      builtinOnly()
      if (!o || typeof o !== 'object' || !d.probeVps) throw new LocalizedError('homebase.sshTarget')
      return d.probeVps({ host: String(o.host ?? ''), user: String(o.user ?? ''), keyFile: String(o.keyFile ?? ''), ...(o.domain ? { domain: String(o.domain) } : {}), ...(o.hostKey ? { hostKey: String(o.hostKey) } : {}) })
    },
    [IPC.homebaseVpsEdge]: (): VpsEdgeInfo | null => {
      const s = d.mode === 'builtin' ? state() : null
      const p = s && homeMode(s) === 'shared' ? s.peers.find((x) => x.kind === 'vps') : undefined
      if (!p) return null
      const pinned = !!p.address?.pin
      return { transport: p.transport === 'https' ? 'https' : 'tailnet', host: peerHostLabel(p), selfsigned: pinned, forward: pinned ? challengeForwardSnippets() : null }
    },
    [IPC.homebaseVpsPairCode]: async () => {
      const c = await api().pairingCode()
      return { ...c, ...(d.qr ? { qrDataUrl: await d.qr(c.url) } : {}) }
    },
    [IPC.homebaseVpsDevices]: async () => api().devices(),
    [IPC.homebaseVpsRevoke]: async (id: unknown) => {
      if (typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id)) throw new LocalizedError('common.invalidId')
      await api().revoke(id)
    },
    [IPC.homebaseVpsAuthLog]: async (limit: unknown) => {
      const n = typeof limit === 'number' && Number.isFinite(limit) ? Math.min(500, Math.max(1, Math.floor(limit))) : 100
      return api().log(n)
    },
    [IPC.homebaseVpsRepair]: async (o: unknown) => {
      builtinOnly()
      if (homeMode(state()) !== 'shared' || !d.repairVps) throw new LocalizedError('sync.notPaired')
      if (repairing) throw new LocalizedError('homebase.edge.repairRunning')
      repairing = true
      try {
        return await d.repairVps(repairInput(o))
      } finally {
        repairing = false
      }
    },
    [IPC.homebaseUpdateVps]: async () => {
      builtinOnly()
      if (homeMode(state()) !== 'shared' || !d.updateVps) throw new LocalizedError('sync.notPaired')
      await d.updateVps()
    },
    [IPC.homebaseVpsUpdate]: (): VpsUpdateStatus => d.autoUpdate?.status() ?? 'current',
    [IPC.othersInbox]: () => d.machines?.list() ?? [],
    [IPC.homebaseGuestOpen]: async (key: unknown) => {
      if (typeof key === 'string') d.guestOpen?.(key)
    },
    [IPC.homebaseMemory]: (): MemoryHomeStatus | null => (d.mode === 'builtin' ? (d.memory?.status() ?? null) : null),
    [IPC.homebaseMemoryMove]: async (to: unknown, without: unknown) => {
      builtinOnly()
      if (!d.memory || (to !== 'mac' && to !== 'vps')) throw new LocalizedError('common.unavailableDot')
      // `without`: the owner was told what is lost when the present home is left behind.
      await (without === true ? d.memory.takeOver(to) : d.memory.moveTo(to))
    },
    [IPC.homebaseMemoryRetry]: async () => {
      builtinOnly()
      if (!d.memory) throw new LocalizedError('common.unavailableDot')
      await d.memory.look()
    },
    [IPC.homebaseRebuildVps]: async (confirm: unknown, keep: unknown) => {
      builtinOnly()
      if (confirm !== true) throw new LocalizedError('homebase.confirmRequired')
      if (homeMode(state()) !== 'shared' || !d.rebuildVps) throw new LocalizedError('sync.notPaired')
      if (state()?.separate) throw new LocalizedError('homebase.ownVpsApart')
      await d.rebuildVps(keep === 'vps' ? 'vps' : 'mac')
    },
    [IPC.homebaseMove]: async (to: unknown, allowOverwrite: unknown) => {
      builtinOnly()
      // Spec 2026-12-12 §10.1: with both machines running there is no home to move.
      if (homeMode(state()) === 'shared') throw new LocalizedError('homebase.sharedNoMove')
      const peer = peerOf(to)
      if (running) throw new LocalizedError('homebase.moveRunning')
      running = true
      try {
        const move = () =>
          d.move(peer, allowOverwrite === true, (p) => {
            moving = p
            d.send(IPC.homebaseMoveProgress, p)
          })
        const result = await (d.alone ? d.alone(move) : move())
        if (result === 'moved') await d.notifyMoved(peer).catch((e) => console.error('Moved notice failed:', e instanceof Error ? e.message : e))
        return result
      } finally {
        running = false
        moving = null
      }
    },
    [IPC.homebaseResolveConflict]: async (winner: unknown) => {
      builtinOnly()
      // Only while the start gate reported a conflict: never a way to name a home without a move.
      if (!d.conflict?.()) throw new LocalizedError('homebase.noConflict')
      const s = state()
      if (!s) throw new LocalizedError('homebase.moveFailed', { reason: String(winner) })
      const peer = peerOf(winner)
      writeHomeState(dir, { ...s, generation: s.generation + 1, home: peer.id, since: now() })
      discardPending(dir)
      d.afterResolve()
    },
    [IPC.homebaseResetCorrupt]: async (confirm: unknown) => {
      builtinOnly()
      if (confirm !== true) throw new LocalizedError('homebase.confirmRequired')
      if (!readHomeStateDetailed(dir).corrupt) throw new LocalizedError('homebase.noConflict')
      const self = machineId(d.userData)
      const at = now()
      resetCorruptToSelf(dir, self, at, () => ({ homeId: randomUUID(), generation: 1, home: self, since: at, peers: [] }))
      d.afterResolve()
    },
    [IPC.homebaseDeleteResting]: async () => {
      builtinOnly()
      const r = findResting(d.userData)[0]
      if (r) await d.deleteResting(r.path)
    },
    [IPC.homebaseHandsStatus]: () => handsStatus(),
    [IPC.homebaseHandsEnable]: async (bots: unknown) => {
      builtinOnly()
      const list = Array.isArray(bots) ? bots.filter((b): b is string => typeof b === 'string' && BOT.test(b)) : []
      const homeId = vpsHomeId()
      if (!(await d.hands.remoteLogin().catch(() => false))) throw new LocalizedError('homebase.remoteLoginOff')
      const line = handsLine({ publicKey: await d.hands.vpsPublicKey(), homeId, cdpPort: d.hands.cdpPort() })
      addHandsLine(d.hands.authorizedKeysFile(), line)
      await d.hands.setRemoteBots(list)
    },
    [IPC.homebaseHandsRevoke]: async () => {
      builtinOnly()
      const s = state()
      // The Mac side first: once our line is gone the VPS cannot reach the Mac, whatever happens remotely.
      if (s) removeHandsLine(d.hands.authorizedKeysFile(), s.homeId)
      await d.hands.setRemoteBots([])
    },
    [IPC.homebaseOpenRemoteLogin]: () => d.hands.openRemoteLoginSettings(),
    [IPC.homebaseGuestView]: async (show: unknown, left: unknown) => {
      d.guestView?.(show === true, typeof left === 'number' && left > 0 && left <= 600 ? Math.round(left) : undefined)
    },
    [IPC.homebaseVpsClaudeStatus]: () => claude().status(),
    [IPC.homebaseVpsClaudeLogin]: () => claude().login(),
    [IPC.homebaseVpsClaudeCancel]: async () => claude().cancel(),
    [IPC.homebaseVpsClaudeCode]: async (code: unknown) => typeof code === 'string' && claude().code(code),
    [IPC.homebaseOwnVps]: async (op: unknown, arg: unknown) => {
      builtinOnly()
      if (!d.own) throw new LocalizedError('common.unavailableDot')
      return d.own.call(op, arg)
    },
    [IPC.homebaseVpsClaudeOpen]: async () => claude().open(),
    // Only a peer of home.json, only over https: never a way to make the app call an address the renderer names.
    [IPC.homebasePeerReachable]: async (id: unknown): Promise<boolean> => {
      if (d.mode !== 'builtin' || typeof id !== 'string') return false
      const p = state()?.peers.find((x) => x.id === id)
      if (!p) return false
      let origin: string
      try {
        const u = new URL(p.url)
        if (u.protocol !== 'https:') return false
        origin = u.origin
      } catch {
        return false
      }
      // A public address may be answered by somebody else (D33); a tailnet origin is only ever the VPS (and a 0.3.0 VPS
      // has no /api/ping yet).
      if (p.transport === 'https') return (d.ping ?? pingVps)(origin, { expectId: p.id, pin: p.address?.pin ?? null }).then((r) => r === 'ok', () => false)
      return (d.reachable ?? answers)(origin).catch(() => false)
    }
  }
}
