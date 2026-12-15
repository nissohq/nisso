import { botLabel } from '../../shared/main-bot'
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { APP_PORTS, DEV_PORTS } from '../../shared/coexist'
import type { MemoryBackend } from '../../shared/engine'
import { decodeError } from '../../shared/i18n/errors'
import { SHARE_PROFILE } from '../../shared/sharing'
import type { SharingSource } from '../../shared/sharing-host'
import { createAdmin } from '../admin/admin'
import { devSlot } from '../app-instance'
import { builtinLayout } from '../engine/paths'
import type { Engine } from '../engine/types'
import type { EngineHttp } from '../engine-api/http'
import type { ChatService } from '../chat/service'
import type { InboxStore } from '../inbox/store'
import { coreRunCli } from '../memory/sink'
import { appEnv } from '../app-env'
import { createFunnel, createLoopbackFunnel } from '../mobile/funnel'
import { createLoopbackTailscale, createTailscale, execFileExec } from '../mobile/tailscale'
import { listProfiles } from '../vault/service'
import { createShareEngineOps, createShareSource, guestToolsMark, guestToolsMarked, guestToolsTurn, packKnowsHindsightShares, packKnowsSharing, shareProfiles, type EngineOpsDeps } from './engine-ops'
import { checkFolder, holdsRepo } from './folder'
import type { BotCard } from './guest-calls'
import { startGuestServer, type GuestServer, type GuestServerOptions } from './guest-server'
import { GuestSessions } from './guest-sessions'
import { GuestTools, type GuestToolsDeps } from './guest-tools'
import { GuestBook, GuestStore } from './guests'
import { SharingHost, type Lent, type SharingHostDeps } from './host'
import { updateManagedLsp } from '../engine/builtin-config'
import { HindsightClient, readHindsightConfig } from '../hindsight/client'
import { forgetHindsight, hindsightGuestMemories, isHindsightMemory } from './hindsight-memories'
import { SharingLog } from './log'
import { forgetMemories, guestMemories, ownersOf, type MemoryOwner } from './memories'
import { lendableMcp } from './profile-files'
import { createKeyGate } from './key-gate'
import { PublicDoor, type PublicDoorDeps } from './public-door'
import { PublishedStore } from './published'
import { reachable } from './reach'
import { memoryShareable, MIN_MACOS, ShareService } from './service'
import { ShareStore } from './store'

export interface SharingDeps {
  userData: string
  engine: Engine
  http: EngineHttp
  chat: EngineOpsDeps['chat']
  memoryBackend(): MemoryBackend
  /** The macOS version, when it is known. */
  systemVersion(): string | undefined
  /** Where the shares find the endpoint of the guests' own tools, which the host runs. */
  guestTools?: GuestToolsSlot
}

/** The endpoint of the guests' own tools, while it listens. */
export class GuestToolsSlot {
  tools: Pick<GuestTools, 'endpointFor'> | null = null
  endpointFor(share: string, o: { fresh: boolean }): ReturnType<GuestTools['endpointFor']> {
    return this.tools?.endpointFor(share, o) ?? null
  }
}

/** The macOS version's first number; null when it cannot be told, or elsewhere. */
export function macosMajor(version: string | undefined): number | null {
  const n = process.platform === 'darwin' ? Number.parseInt(version ?? '', 10) : NaN
  return Number.isNaN(n) ? null : n
}

function engineDeps(d: SharingDeps): EngineOpsDeps {
  const { engine } = d
  const layout = builtinLayout(d.userData)
  return {
    layout,
    engine: { mode: () => engine.mode, status: () => engine.status(), cli: (args, o) => engine.cli(args, o), ensureProfilePlugins: (p) => engine.ensureProfilePlugins?.(p) },
    http: d.http,
    admin: createAdmin(d.http),
    chat: d.chat,
    memoryBackend: d.memoryBackend,
    nissoCli: coreRunCli(layout)
  }
}

/** The app's shares; from here on the rest of the app knows which folders are lent. What a quit left unfinished is dealt with at once; the shares run again once the engine does. */
export function createSharing(d: SharingDeps): ShareService {
  const { engine, userData } = d
  const deps = engineDeps(d)
  const { layout } = deps
  const store = new ShareStore(userData)
  const service = new ShareService(store, {
    ops: createShareEngineOps(deps),
    source: createShareSource(deps),
    mode: () => engine.mode,
    servePid: () => engine.servePid?.() ?? null,
    macos: () => macosMajor(d.systemVersion()),
    memoryBackend: d.memoryBackend,
    packKnowsSharing: () => packKnowsSharing(layout),
    packKnowsHindsightShares: () => packKnowsHindsightShares(layout),
    profileHome: (name) => join(layout.home, 'profiles', name),
    shareProfiles: () => shareProfiles(layout),
    checkFolder: (path, others) => checkFolder(path, { others, engineHome: layout.home, userData }),
    holdsRepo: (path) => holdsRepo(path),
    // Null while it does not listen: a share that allows the guest's own tools then waits for it.
    guestTools: (id, o) => d.guestTools?.endpointFor(id, o) ?? null
  })
  // What a guest left in a folder stays there after the share: the engine's language servers keep away from every one ever lent.
  service.onChange(() => {
    try {
      updateManagedLsp(layout, store.everLent())
    } catch (e) {
      console.error('Sharing: the language servers could not be kept out:', e instanceof Error ? e.message : e)
    }
  })
  const log = (e: unknown): void => console.error('Sharing:', e instanceof Error ? e.message : e)

  void service.recover().catch(log)
  const look = (): void => {
    // In a promise at once: a list that cannot be read must not stop the engine.
    void (async () => service.serveChanged())().catch(log)
  }
  engine.onServe?.(look)
  look()
  return service
}

// ---- the host

/** A profile's folder in the built-in engine's home. */
const profileHome = (home: string, profile: string): string => (profile === 'default' ? home : join(home, 'profiles', profile))

/** What the engine's own list of the bots says of one, from its file: that list is there only while the engine runs. */
export function botInfo(home: string, profile: string): { name: string; description: string } {
  let o: Record<string, unknown> = {}
  try {
    const v: unknown = parse(fs.readFileSync(join(profileHome(home, profile), 'profile.yaml'), 'utf8'), { logLevel: 'error' })
    if (v !== null && typeof v === 'object') o = v as Record<string, unknown>
  } catch {
    // it has none
  }
  const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  return { name: botLabel(profile, text(o.display_name)), description: text(o.description) }
}

/** The owner's bots, and why one cannot be lent. */
export async function shareSources(deps: Pick<EngineOpsDeps, 'layout' | 'nissoCli' | 'engine' | 'memoryBackend'>): Promise<SharingSource[]> {
  if (deps.engine.mode() !== 'builtin') return []
  const { home } = deps.layout
  const source = createShareSource(deps)
  const out: SharingSource[] = []
  for (const profile of listProfiles(join(home, 'profiles'))) {
    const mine: SharingSource = { profile, name: botInfo(home, profile).name, mcp: [], memoryShareable: memoryShareable(deps.memoryBackend(), () => packKnowsHindsightShares(deps.layout)), cannot: null }
    try {
      const src = await source(profile, { memory: false })
      if (!src) continue
      mine.mcp = lendableMcp(src.configYaml, src.env)
    } catch (e) {
      mine.cannot = decodeError(e)?.code ?? 'sharing.sourceConfig'
    }
    out.push(mine)
  }
  return out
}

export interface GuestToolsSwitchDeps {
  book: Pick<GuestBook, 'isOn' | 'guests' | 'onChange'>
  shares: Pick<ShareService, 'list' | 'get' | 'onChange' | 'checkPending'>
  slot: GuestToolsSlot
  /** The engine's mark of the profile holds the session. */
  marked: GuestToolsDeps['marked']
}

/**
 * The endpoint of the guests' own tools: from the first start of the guests' server on, it listens while sharing is
 * on and some share allows them, and at no other time. It is not closed when only the guests' server goes (the
 * tailnet failed, say): the shares that run keep its address, so it must not move.
 */
export function guestToolsSwitch(d: GuestToolsSwitchDeps): { tools: GuestTools; serverUp(server: GuestServer): void } {
  let server: GuestServer | null = null
  let up = false
  let queue: Promise<void> = Promise.resolve()
  /** `unknown`: the state that holds now stays (a closed endpoint would open again on another port). */
  const isOn = (unknown: boolean): boolean => {
    try {
      return d.book.isOn()
    } catch {
      return unknown
    }
  }
  const deps: GuestToolsDeps = {
    share: (id) => {
      const s = d.shares.get(id)
      if (!s || s.state !== 'ready' || !s.guestMcp || !isOn(false)) return null
      const guest = d.book.guests().find((g) => g.id === s.guestId)
      return guest?.state === 'active' && server?.connected(s.guestId) === true ? s : null
    },
    marked: d.marked,
    turnKey: (share, session, turn) => server?.turnKey(share, session, turn) ?? null,
    relay: async (share, call, signal) => (server ? server.relay(share, call, signal) : { ok: false, reason: 'gone' })
  }
  const tools = new GuestTools(deps)
  /**
   * What a share holds at the endpoint (secret, sessions, offer) goes once it stopped, ended or no longer allows them,
   * or its guest may not come in. Not while it is only checked again (stopped with a reason): a check that stops
   * nothing keeps the secret of the engine that runs.
   */
  const forget = (): void => {
    let guests: { id: string; state: string }[]
    try {
      guests = d.book.guests()
    } catch {
      return // who may come in cannot be told; the endpoint refuses each call by itself
    }
    for (const id of tools.known()) {
      const s = d.shares.get(id)
      const out = !s || s.state === 'ending' || !s.guestMcp || (s.state === 'stopped' && s.reason === null) || guests.find((g) => g.id === s.guestId)?.state !== 'active'
      if (out) tools.forget(id)
    }
  }
  const wanted = (): boolean => server !== null && isOn(up) && d.shares.list().some((s) => s.guestMcp && s.state !== 'ending')
  const sync = (): void => {
    try {
      forget()
    } catch (e) {
      console.error("Sharing: the guests' tools:", e instanceof Error ? e.message : e)
    }
    queue = queue.then(async () => {
      const want = wanted()
      if (want && !up) {
        await tools.start()
        up = true
        d.slot.tools = tools
        // The shares that waited for it.
        await d.shares.checkPending()
      } else if (!want && up) {
        d.slot.tools = null
        up = false
        await tools.close()
      }
    }).catch((e) => console.error("Sharing: the guests' tools:", e instanceof Error ? e.message : e))
  }
  return {
    tools,
    serverUp(s) {
      if (server === null) {
        d.book.onChange(sync)
        d.shares.onChange(sync)
      }
      server = s
      sync()
    }
  }
}

export interface HostDeps extends SharingDeps {
  chat: ChatService
  shares: ShareService
  inbox: Pick<InboxStore, 'items' | 'upsertExternal' | 'resolve'>
  /** A run from the sources never uses the installed app's port, nor Tailscale. */
  isPackaged: boolean
  /** For tests. */
  tailscale?: SharingHostDeps['tailscale']
  port?: number
  publicWay?: ReturnType<typeof publicWayIn>
}

/** The port of the guests' server, and what puts it on the tailnet. */
export function wayIn(isPackaged: boolean, env: NodeJS.ProcessEnv = process.env): { port: number; tailscale: SharingHostDeps['tailscale'] } {
  if (!isPackaged) return { port: DEV_PORTS.sharing + devSlot(env) * 10, tailscale: createLoopbackTailscale() }
  return { port: APP_PORTS.sharing, tailscale: createTailscale(execFileExec(), undefined, undefined, APP_PORTS.sharingHttps, true) }
}

/** The door from the internet, while it is being built: only with `<prefix>PUBLIC_DOOR`. A run from the sources has one on
 * this machine alone, unless that is `funnel`. */
export function publicWayIn(isPackaged: boolean, env: NodeJS.ProcessEnv = process.env): Pick<PublicDoorDeps, 'port' | 'funnel' | 'status' | 'reach'> | null {
  const how = appEnv('PUBLIC_DOOR', env)
  if (!how || how === '0') return null
  const port = isPackaged ? APP_PORTS.sharingPublic : DEV_PORTS.sharingPublic + devSlot(env) * 10
  if (!isPackaged && how !== 'funnel') return { port, funnel: createLoopbackFunnel(), status: createLoopbackTailscale().status, reach: reachable }
  return { port, funnel: createFunnel(execFileExec()), status: createTailscale(execFileExec()).status, reach: reachable }
}

/** Lending bots to guests. Touches nothing until it is started, and then only if sharing is on. */
export function createSharingHost(d: HostDeps): SharingHost {
  const { userData, engine, shares, chat } = d
  const deps = engineDeps(d)
  const { layout } = deps
  const sessions = new GuestSessions(userData)
  const log = new SharingLog(userData)
  const botName = (profile: string): string => botInfo(layout.home, profile).name
  const book = new GuestBook(new GuestStore(userData), shares, Date.now, botName)
  const ops = createShareEngineOps(deps)
  const bot = async (profile: string): Promise<BotCard> => ({
    ...botInfo(layout.home, profile), avatar: await chat.avatar(profile).catch(() => null)
  })
  const way = wayIn(d.isPackaged)
  const port = d.port ?? way.port
  /** Whose memory a share's guest wrote into. A bot may have got another name once none of its shares was left. */
  const owners = (s: Lent): MemoryOwner[] => {
    if (!s.ended) return [{ home: profileHome(layout.home, s.sourceProfile), agentId: s.sourceProfile }]
    const bots = listProfiles(join(layout.home, 'profiles')).filter((p) => !SHARE_PROFILE.test(p))
    return ownersOf([...new Set(['default', ...bots])].map((p) => profileHome(layout.home, p)), s.id)
  }
  const hindsight = new HindsightClient(() => readHindsightConfig('default', layout.home))
  /** The Hindsight banks a share's guest wrote into: the lent bot's, or once it ended every bot's. */
  const banksOf = async (s: Lent): Promise<string[]> => {
    const bots = s.ended ? ['default', ...listProfiles(join(layout.home, 'profiles')).filter((p) => !SHARE_PROFILE.test(p))] : [s.sourceProfile]
    const banks = await Promise.all([...new Set(bots)].map(async (p) => (await readHindsightConfig(p, layout.home)).bankId))
    return [...new Set(banks.filter((b): b is string => !!b))]
  }
  const marked = (profile: string, session: string): boolean => guestToolsMarked(layout, profile, session)
  const guestTools = guestToolsSwitch({ book, shares, slot: d.guestTools ?? new GuestToolsSlot(), marked })
  const doorWay = d.publicWay === undefined ? publicWayIn(d.isPackaged) : d.publicWay
  const door: PublicDoor | undefined = doorWay ? new PublicDoor({ ...doorWay, book, published: new PublishedStore(userData, 'sharing-public-door.json'), changed: () => host.doorChanged(), closed: () => gate?.dropAll() }) : undefined
  const gate = door ? createKeyGate({ book, log, origin: () => door.origin() }) : undefined
  const server = async (o: Pick<GuestServerOptions, 'onConnected'>): Promise<GuestServer> => {
    const s = await startGuestServer({
      ...o, port, publicGate: gate, book, shares, chat, sessions, log, hostName: () => os.hostname().replace(/\.local$/, ''), bot, tools: guestTools.tools,
      // The banner: a mark that cannot be read shows as one, but is not kept.
      marked: (profile, session) => guestToolsMark(layout, profile, session),
      turnOf: (profile, session) => guestToolsTurn(layout, profile, session)
    })
    guestTools.serverUp(s)
    return s
  }
  const host: SharingHost = new SharingHost({
    book, shares, sessions, log, botName, inbox: d.inbox, door,
    tailscale: d.tailscale ?? way.tailscale,
    published: new PublishedStore(userData),
    port,
    startServer: server,
    cannot: () => {
      if (engine.mode !== 'builtin') return 'external'
      if ((macosMajor(d.systemVersion()) ?? 0) < MIN_MACOS) return 'macosOld'
      return packKnowsSharing(layout) ? null : 'engineOld'
    },
    sources: () => shareSources(deps),
    checkFolder: async (path, id) => {
      const real = checkFolder(path, { others: shares.list().flatMap((s) => (s.folder && s.id !== id ? [s.folder.path] : [])), engineHome: layout.home, userData })
      await holdsRepo(real)
    },
    memories: async (s) => {
      const own = owners(s).flatMap((o) => guestMemories(o, s.id))
      return d.memoryBackend() === 'hindsight' ? [...(await hindsightGuestMemories(hindsight, await banksOf(s), s.id)), ...own] : own
    },
    forget: async (s, id) => {
      if (d.memoryBackend() === 'hindsight' && (id === 'all' || isHindsightMemory(id))) await forgetHindsight(hindsight, await banksOf(s), s.id, id)
      if (isHindsightMemory(id)) return
      const all = owners(s)
      const which = id === 'all' ? all : all.filter((o, i) => all.length === 1 || i === all.findIndex((x) => guestMemories(x, s.id).some((m) => m.id === id)))
      for (const o of which) await forgetMemories(deps.nissoCli, o, s.id, id)
    },
    profiles: () => shareProfiles(layout),
    deleteProfile: (name) => ops.deleteProfile(name)
  })
  return host
}

/** Only a Tailscale that hangs takes so long. What is not taken back by then stays on the internet, or on the tailnet, until the next start. */
const QUIT_CAP_MS = 8000

interface QuittingApp {
  on(event: 'before-quit', cb: (e: { preventDefault(): void }) => void): unknown
  quit(): void
}

/** Starts it, and holds the quit, if something is up then, until it is off the tailnet. */
export function startSharing(app: QuittingApp, host: Pick<SharingHost, 'start' | 'stop' | 'isUp' | 'wake'>, power?: { on(event: 'resume', cb: () => void): unknown }): void {
  let state: 'runs' | 'stops' | 'stopped' = 'runs'
  app.on('before-quit', (e) => {
    if (state === 'stopped') return
    if (state === 'runs' && !host.isUp()) {
      state = 'stopped'
      void host.stop().catch(() => undefined)
      return
    }
    e.preventDefault()
    if (state === 'stops') return
    state = 'stops'
    const cap = new Promise<void>((resolve) => setTimeout(resolve, QUIT_CAP_MS).unref?.())
    void Promise.race([host.stop().catch(() => undefined), cap]).finally(() => {
      state = 'stopped'
      setImmediate(() => app.quit()) // in the same tick the preventDefault above would overrule it
    })
  })
  power?.on('resume', () => host.wake())
  void host.start().catch((e) => console.error('Sharing:', e instanceof Error ? e.message : e))
}
