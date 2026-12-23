import { deskHandlers } from './desk-handlers'
import { providerPluginsDir } from './provider-plugins'
import { SERVER_ENV, VPS_USER } from '../shared/legacy-names'
import fs from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import webpush from 'web-push'
import { botInfo } from '../main/bots/bot-info'
import { createBoardChangeNotifier } from '../main/board-changes'
import { createBroadcaster } from '../main/broadcast'
import { passOn } from '../main/live'
import { wireBackground } from '../main/background-wiring'
import { ChatSocket } from '../main/chat/socket'
import { SERVER_STAGING_DIR, setStagingDir } from '../main/chat/staging'
import { keepUploads } from '../main/chat/uploads'
import { setCurrentEngine } from '../main/engine/current'
import { createBuiltinEngine } from '../main/engine/builtin'
import { serveTokenStore } from '../main/engine/create'
import { builtinLayout } from '../main/engine/paths'
import { memoryPackActiveIn } from '../main/engine/state'
import type { Engine } from '../main/engine/types'
import { setSensitiveDirs } from '../main/files/fs-service'
import { createHome, fetchStuckTasks } from '../main/home'
import { CronPoller } from '../main/inbox/cron-poller'
import { KanbanFeed } from '../main/inbox/kanban-feed'
import { StuckPoller } from '../main/inbox/stuck-poller'
import { ReportWaker } from '../main/inbox/report-waker'
import { InboxTimers } from '../main/inbox/timers'
import { DEFAULT_MCP_PORT, loadMcpConfig, saveMcpConfig } from '../main/mcp/config'
import { startAppMcp } from '../main/mcp/server'
import { DeviceStore } from '../main/mobile/devices'
import { createBridgeAuth } from '../main/mobile/auth'
import { AUTH_LOG_FILE } from '../core/auth/audit'
import { machineId } from '../core/homebase/machine-id'
import { expoSender } from '../main/mobile/expo-push'
import { createPusher, loadOrCreateVapid } from '../main/mobile/push'
import { startBridge, type BridgeOpts } from '../main/mobile/server'
import { DEFAULT_MOBILE_PORT } from '../main/mobile/tailscale'
import { planNotifications, type PlannedNotification } from '../main/notify-policy'
import { Prefs } from '../main/prefs'
import { LedgerWatcher } from '../main/skills/ledger-watcher'
import { StateFile } from '../main/state-file'
import { listProfiles } from '../main/vault/service'
import { setShareLookup } from '../main/share-lock'
import { GuestStore } from '../main/sharing/guests'
import { ShareStore } from '../main/sharing/store'
import type { InboxItem } from '../shared/inbox'
import { IPC } from '../shared/ipc'
import { nodeExec, type Exec } from '../core/exec'
import { systemdEngine } from '../core/vps/systemd-engine'
import { VPS_PATHS } from '../core/vps/units'
import { clearHomebaseItem, raiseHomebaseItem, syncConflictItem } from '../core/homebase/items'
import { startCertWatch } from './edge'
import { findResting, restingDue } from '../core/move/local-side'
import { computeStartPlan, type StartPlan } from '../core/homebase/start-plan'
import { machineWork } from '../core/machine-work'
import { serverApps } from './apps'
import { headlessHandlers, remoteHandlers } from '../core/remote-handlers'
import { createCoreServices } from '../core/services'
import { homeKanban, startHandsWatch } from './hands'
import { bridgeHomebase } from '../main/mobile/home-route'
import { serverHost } from './host'
import { machineState } from './machine-state'
import { hubSide } from './sync-wiring'
import { engineRunner } from '../main/vault/cli'
import { backHoldRelease } from './back-hold-release'
import { RETRY_MS, vpsBotsMcp } from './bots-mcp'
import { cronFlock } from './flock'
import { cronSyncOn } from './cron-sync-on'
import { startChannelsCleanup } from '../core/channels-cleanup'

export interface ServerOptions {
  /** The brain's state dir (on the VPS `~VPS_USER/brain`); the engine lives in `<data>/engine` like the Mac's. */
  dataDir: string
  env: NodeJS.ProcessEnv
  /** External commands of the systemd engine (`SERVER_ENV.ENGINE=systemd`); default `nodeExec()`. */
  exec?: Exec
  /** The engine to run; default the built-in engine on `builtinLayout(dataDir)`. */
  engine?: Engine
}

export interface RunningServer {
  /** Idempotent: stops the timers, the bridge, the MCP and (if this server started it) the engine. */
  stop(): Promise<void>
  ports: { bridge: number; mcp: number; public: number | null }
  plan: StartPlan
  /** The "waiting for the Mac" watch runs (home, hands set up, at least one hands bot). */
  handsWatch: boolean
}

/** The public listener (the edge's upstream), spec https pairing §4. */
export const DEFAULT_PUBLIC_PORT = 47805

function portFrom(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`${name} must be a port number, got: ${raw}`)
  return n
}

/** The web UI for phones and the VPS view: beside the brain in the server pack, or the checkout's `out/renderer`. */
export function staticDirOf(env: NodeJS.ProcessEnv, here: string): string {
  const set = env[SERVER_ENV.STATIC_DIR]
  if (set) return set
  const packed = join(here, 'renderer')
  return fs.existsSync(join(packed, 'mobile.html')) ? packed : join(here, '../renderer')
}

/** `SERVER_ENV.PUBLIC_ORIGINS` (spec https pairing §7.5): `https://<ip>[:port][,https://<domain>]`; bad entries dropped. */
export function publicOrigins(env: NodeJS.ProcessEnv): string[] {
  return String(env[SERVER_ENV.PUBLIC_ORIGINS] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => {
      try {
        const u = new URL(s)
        return u.protocol === 'https:' && u.origin === s
      } catch {
        return false
      }
    })
}

/**
 * The headless brain: core services, the phone bridge with push and the app MCP, all on 127.0.0.1. The bridge's
 * tailnet listener is published by `tailscale serve`; its public listener (only with SERVER_ENV.PUBLIC_ORIGINS) by the
 * edge (Caddy), spec https pairing §4. The engine and the background timers start only when this machine is the home (`startPlan`).
 */
export async function startServer(o: ServerOptions): Promise<RunningServer> {
  const dataDir = o.dataDir
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const bridgePort = portFrom(o.env, SERVER_ENV.BRIDGE_PORT, DEFAULT_MOBILE_PORT)
  const mcpPort = portFrom(o.env, SERVER_ENV.MCP_PORT, DEFAULT_MCP_PORT)
  const host = serverHost(dataDir)
  const prefs = new Prefs(new StateFile(join(dataDir, 'prefs.json')), { backupDir: join(dataDir, 'backups'), memoryPackActive: () => memoryPackActiveIn(builtinLayout(dataDir)) })
  const crypto = { encrypt: (s: string) => host.secretBox.seal(s), decrypt: (b: Buffer) => host.secretBox.open(b) }
  const engine =
    o.engine ??
    (() => {
      const layout = builtinLayout(dataDir)
      // The VPS units: systemd supervises the engine, the brain only asks it (sudoers drop-in).
      if (o.env[SERVER_ENV.ENGINE] === 'systemd') return systemdEngine({ layout, exec: o.exec ?? nodeExec(), appId: o.env[SERVER_ENV.APP_ID] || VPS_USER, memoryBackend: () => prefs.get().engine.memory, packDir: VPS_PATHS.enginePack, providerPluginsDir: providerPluginsDir() })
      return createBuiltinEngine({ layout, memoryBackend: () => prefs.get().engine.memory, tokenStore: serveTokenStore(layout, crypto) })
    })()
  setCurrentEngine(engine)
  // As on the Mac: the file viewers never show the app's own data (tokens, device keys, the engine's home).
  setSensitiveDirs([dataDir])
  // The phone's rename of a bot that has shares is refused from the stored shares (this process has no share service).
  setShareLookup(() => new ShareStore(dataDir).list(), () => new GuestStore(dataDir).load().guests.map((g) => g.name))

  let bridge: Awaited<ReturnType<typeof startBridge>> | null = null
  // A visible phone is "someone looking" (there is no window here).
  const visibleDevices = (): Set<string> => bridge?.visibleDeviceIds() ?? new Set()
  let restingDueNow = false
  const plan = computeStartPlan({
    mode: engine.mode,
    userData: dataDir,
    kind: 'server',
    // C1: a VPS is a guest until a move commits there (its units only start as home anyway).
    freshIsGuest: o.env[SERVER_ENV.ENGINE] === 'systemd',
    onState: () => {
      restingDueNow = findResting(dataDir).some((r) => restingDue(r.at, Date.now()))
    }
  })
  let published: ReturnType<typeof serverApps> | null = null
  const core = createCoreServices({
    apps: () => published,
    host,
    engine,
    baseUrl: await engine.baseUrl(),
    tokenFile: join(dataDir, 'tokens.bin'),
    isRendererAttentive: () => visibleDevices().size > 0,
    prefs,
    packDir: o.env[SERVER_ENV.ENGINE] === 'systemd' ? VPS_PATHS.enginePack : undefined
  })
  syncConflictItem(core.inbox, plan.conflict)
  const apps = (published = serverApps({ dataDir, engineHome: engine.home(), inbox: core.inbox }))
  apps.on('removed', (slug: string) => core.projects.itemDeleted({ kind: 'app', key: slug }))
  // Nisso has no messaging channels: once per machine their tokens, platforms and pairings go before the engine starts,
  // and the jobs' channel deliveries once its API answers.
  let channelsCleanup: { stop(): void } | null = null
  try {
    channelsCleanup = startChannelsCleanup({ engine, dataDir, http: core.http, inbox: core.inbox })
  } catch (e) {
    console.error('Channels cleanup failed:', e instanceof Error ? e.message : e)
  }
  // The bots' entries for this machine's app MCP server (the sync leaves the Mac's out): written after each sync pass,
  // once the server is up (set below).
  let mcpUrlFor: ((profile: string) => string) | null = null
  const botProfiles = () => listProfiles(join(engine.home(), 'profiles'))
  const mcpBots = vpsBotsMcp({ urlFor: () => mcpUrlFor, profiles: botProfiles, run: engineRunner(() => engine) })
  // Spec 2026-12-12: shared mode with a paired Mac: the sync hub, and this machine's own gateway loop.
  let shared: ReturnType<typeof hubSide> = null
  try {
    shared = hubSide({ apps, dataDir, core, engine, packDir: o.env[SERVER_ENV.ENGINE] === 'systemd' ? VPS_PATHS.enginePack : undefined, bots: mcpBots })
  } catch (e) {
    console.error('Sync hub setup failed:', e instanceof Error ? e.message : e)
  }
  // A guest: a home.json names another machine (not a conflict, not today's no-homebase case).
  const guest = !plan.engine && !plan.conflict && engine.mode === 'builtin'
  if (restingDueNow) raiseHomebaseItem(core.inbox, 'resting')

  const stops: (() => void | Promise<void>)[] = []
  if (channelsCleanup) stops.push(() => channelsCleanup.stop())
  if (shared) {
    const sh = shared
    stops.push(() => sh.stop())
  }
  if (!cronSyncOn(dataDir)) {
    // B7 (M-B7e): no cron sync (no sync side, or one whose key does not open), so nobody releases what the gateway's
    // start step held: resumed here under the engine's lock (a try a minute while a lock is held elsewhere, for an hour
    // at most). N-R8: never where the cron sync runs, also when its setup failed (the homes are not known here; the next
    // start's step decides with the sync's state).
    const release = backHoldRelease({ home: engine.home(), profiles: () => listProfiles(join(engine.home(), 'profiles')), lock: cronFlock })
    stops.push(() => release.stop())
  }
  const devices = new DeviceStore(new StateFile(join(dataDir, 'mobile-devices.json')))
  const origins = publicOrigins(o.env)
  const publicPort = origins.length ? portFrom(o.env, SERVER_ENV.PUBLIC_PORT, DEFAULT_PUBLIC_PORT) : null
  const auth = createBridgeAuth({ id: machineId(dataDir), devices, origins: () => origins, logFile: join(dataDir, AUTH_LOG_FILE) })
  stops.push(() => auth.dispose())
  setStagingDir(SERVER_STAGING_DIR)
  const uploads = keepUploads(devices)
  stops.push(() => uploads.stop())

  // Web Push is optional, as on the Mac: a failure leaves push off and the rest running.
  let push: BridgeOpts['push']
  let notifyPhone: (plans: PlannedNotification[]) => void = () => undefined
  try {
    const vapid = loadOrCreateVapid(new StateFile(join(dataDir, 'mobile-vapid.json')))
    if (!vapid) throw new Error('no VAPID keys')
    const pusher = createPusher({
      devices,
      vapid,
      // No desk here: the owner is always "away" from the server, so that is no choice.
      choices: ['always', 'never'],
      expo: expoSender(),
      send: (sub, payload, opts) => webpush.sendNotification(sub, payload, opts),
      items: () => core.inbox.items(),
      isEnabled: () => true,
      isAway: () => true,
      visibleDeviceIds: visibleDevices
    })
    stops.push(() => pusher.dispose())
    push = {
      publicKey: pusher.publicKey,
      subscribe: (id, sub) => void devices.setPush(id, sub),
      unsubscribe: (id) => void devices.setPush(id, null),
      test: pusher.test,
      when: pusher.when,
      setWhen: (id, when) => void devices.setPushWhen(id, when)
    }
    // Only the home pushes.
    if (plan.push) notifyPhone = (plans) => pusher.notify(plans)
  } catch (e) {
    console.error('Push setup failed:', e instanceof Error ? e.message : e)
  }
  host.setNotifySink((plans) => notifyPhone(plans))
  stops.push(() => host.setNotifySink(null))

  const stopAll = async (): Promise<void> => {
    for (const s of stops.splice(0).reverse()) {
      try {
        await s()
      } catch (e) {
        console.error('Server stop step failed:', e instanceof Error ? e.message : e)
      }
    }
  }

  try {
    const broadcaster = createBroadcaster(() => [])
    stops.push(passOn({ ...core, apps }, broadcaster))
    stops.push(() => core.dictation.stop())
    void core.dictation.start()
    await apps.start()
    stops.push(() => apps.stop())
    const home = createHome(core.http)
    const work = machineWork({ profiles: () => listProfiles(join(engine.home(), 'profiles')), sessions: (profile) => core.chat.sessionsPage({ profile }), boards: () => home.boards(), board: (slug) => home.board(slug) })
    const desk = deskHandlers({ core, apps, dataDir, env: o.env, broadcaster })
    stops.push(() => desk.stop())
    bridge = await startBridge({
      handlers: { ...remoteHandlers(core), ...headlessHandlers(core), [IPC.appsList]: () => apps.views() },
      apps: { currentVersion: (slug) => apps.store.get(slug)?.currentVersion ?? null, port: () => apps.port() },
      deskHandlers: desk.handlers,
      headless: true,
      devices,
      broadcaster,
      chat: core.chat,
      snapshot: () => ({ conn: core.connection.getState(), inbox: core.inbox.items() }),
      botName: (id) => botInfo(engine.home(), id).name,
      staticDir: staticDirOf(o.env, import.meta.dirname),
      // The Tailscale identity allowed in (tailscale serve sets the same owner header as on the Mac).
      ownerLogin: () => o.env[SERVER_ENV.OWNER_LOGIN] || null,
      devMode: false,
      port: bridgePort,
      legacyTokens: o.env[SERVER_ENV.LEGACY_TOKENS] !== 'off',
      push,
      uploads,
      machineState: () =>
        machineState({
          items: () => core.inbox.items(),
          nameOf: (id) => botInfo(engine.home(), id).name,
          turns: () => core.chat.runningTurns(),
          bots: () => home.bots(),
          jobs: () => core.cron.cronJobs('all'),
          work
        }),
      // 30: /api/home; a guest server forwards the phone to the home (a home never proxies).
      ...bridgeHomebase(dataDir, guest),
      sync: shared ? (req, res, pathname, principal) => shared.hub.handle(req, res, pathname, principal) : null,
      auth,
      publicPort
    })
    const b = bridge
    stops.push(() => b.close())

    // The VPS's bots get what the Mac's bots do: they ask and message the owner (the card is in the VPS's Needs you, which
    // the Mac and the phone show too), work with projects and publish apps.
    const mcp = await startAppMcp({
      asks: core.asks,
      talks: core.talks,
      apps,
      projects: core.botProjects,
      profiles: () => listProfiles(),
      config: loadMcpConfig(dataDir, undefined, mcpPort || DEFAULT_MCP_PORT),
      saveConfig: (c) => saveMcpConfig(dataDir, c),
      port0: mcpPort === 0
    })
    stops.push(() => mcp.stop())
    const mcpListenPort = Number(new URL(mcp.url).port)
    if (shared) {
      mcpUrlFor = (p) => mcp.urlFor(p)
      // Every own bot at start; after the first sync pass.
      for (const p of botProfiles()) mcpBots.changed(p)
      // A bot whose registration failed is tried again every hour.
      const retry = setInterval(() => void mcpBots.retryFailed().catch(() => undefined), RETRY_MS)
      retry.unref?.()
      stops.push(() => clearInterval(retry))
    }

    core.connection.start()
    stops.push(() => core.connection.stop())

    if (plan.background) {
      const notify = (plans: PlannedNotification[]): void => notifyPhone(plans)
      void core.projects.syncEngine()
      const wiring = wireBackground({
        auth: core.auth,
        http: core.http,
        store: core.inbox,
        createFeed: (getCursor, onAuthRejected) => new KanbanFeed(core.baseUrl, core.http, getCursor, { onAuthRejected }),
        createPoller: () => new CronPoller(core.http, core.inbox).on('polled', () => void core.projects.syncEngine()),
        createStuckPoller: () => new StuckPoller(() => fetchStuckTasks(core.http, { strict: true }), core.inbox),
        createSkillWatcher: () => new LedgerWatcher({ root: engine.home(), store: core.inbox, isChatSession: () => false }),
        createTimers: (release) => new InboxTimers(core.inbox, notify, undefined, release),
        createReportWaker: () => new ReportWaker(core.http, (id, profile) => core.chat.wake(id, profile)),
        notify,
        createChatSocket: (onAuthRejected) => new ChatSocket(core.baseUrl, core.http, { onAuthRejected }),
        chat: core.chat,
        onFeedHealth: (h) => core.connection.setFeed(h)
      })
      core.projects.on('board', wiring.boardMade)
      stops.push(() => wiring.stop())
      const boards = createBoardChangeNotifier((slug) => broadcaster.send(IPC.boardChanged, slug))
      const offFeed = wiring.onFeedEvents((board, events) => boards.changed(board, events.length))
      stops.push(() => (offFeed(), boards.dispose()))
      const onAskItems = (items: InboxItem[]) => notify(planNotifications(items))
      core.asks.on('items', onAskItems)
      stops.push(() => void core.asks.off('items', onAskItems))
      core.proposals.on('items', onAskItems)
      stops.push(() => void core.proposals.off('items', onAskItems))
    }

    let handsWatch = false
    if (plan.background) {
      const w = startHandsWatch({ dataDir, engine, inbox: core.inbox, kanban: homeKanban(createHome(core.http)) })
      if (w) {
        handsWatch = true
        stops.push(() => w.stop())
      }
    }

    if (plan.engine) {
      void engine.start().catch((e) => console.error('Engine start failed:', e instanceof Error ? e.message : e))
      // Under systemd the engine units outlive a brain restart (a restart must not bounce the gateway); go-guest stops them.
      if (o.env[SERVER_ENV.ENGINE] !== 'systemd') stops.push(() => engine.stop())
    }

    shared?.start()

    // Spec https pairing §7.6: the edge's certificate, every 6 hours (a public install only).
    if (origins.length) {
      const watch = startCertWatch({
        env: o.env,
        log: auth.log,
        onFailing: (failing) => (failing ? raiseHomebaseItem(core.inbox, 'certFailing') : clearHomebaseItem(core.inbox, 'certFailing'))
      })
      stops.push(() => watch.stop())
    }

    let stopping: Promise<void> | null = null
    return {
      plan,
      handsWatch,
      ports: { bridge: b.port, mcp: mcpListenPort, public: b.publicPort },
      stop: () => (stopping ??= stopAll())
    }
  } catch (e) {
    await stopAll()
    throw e
  }
}

/** Run as a program (`node out/server/index.mjs …`): the CLI, then exit with its code. */
function isEntry(): boolean {
  const arg = process.argv[1]
  if (!arg) return false
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(arg)).href
  } catch {
    return false
  }
}

if (isEntry()) {
  void import('./cli')
    .then(({ main }) => main(process.argv.slice(2), { stdout: (s) => void process.stdout.write(s), env: process.env }))
    // Only once all of it is out: into a pipe (SSH), a long answer was cut off at 8 KB.
    .then((code) => void process.stdout.write('', () => process.exit(code)))
}
