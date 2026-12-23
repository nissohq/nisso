// Builds the Browser on Electron: the views, the relay, the hold clock, "Take over" and the engine registration.
// Real data: only the packaged app (or a dev run with NISSO_BROWSER_REGISTER=1, and that only with a throwaway
// HERMES_HOME) ever writes a profile's browser.cdp_url or toolsets; a dev instance otherwise keeps the switch local.
import crypto from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, net, session, WebContentsView, type Session } from 'electron'
import type { ChatEvent } from '../../shared/chat'
import { IPC } from '../../shared/ipc'
import { tellConversation } from '../chat/tell'
import { broadcaster } from '../broadcast-electron'
import { createAdmin } from '../admin/admin'
import { tMain } from '../i18n'
import { devSlot } from '../app-instance'
import type { Services } from '../services'
import { StateFile } from '../state-file'
import { engineRunner } from '../vault/cli'
import type { TakeoverToolsService } from '../mcp/takeover-tools'
import { startCdpRelay, type CdpRelay } from './cdp-relay'
import { HoldClock } from './hold'
import { jobRuns, waitsForOwner } from './jobs'
import { browserHandlers } from './ipc'
import { BrowserManager, cleanUserAgent } from './manager'
import { readProfileEnv, readRegistration, setRegistration, type RegisterDeps } from './register'
import { DEFAULT_RELAY_PORT, DEV_RELAY_PORT, loadRelayConfig, relayProfile, saveRelayConfig, type RelayConfig } from './relay-config'
import { maskRelayUrl, relayUrl, SecretBook } from './relay-routes'
import { BrowserService } from './service'
import { TakeoverService } from './takeover'
import { asksSomething, isBrowserTool, TabTidy } from './tidy'
import { LocalizedError } from '../../shared/i18n/errors'
import { appEnv } from '../app-env'

let svc: BrowserService | null = null
let takeover: TakeoverService | null = null
let hold: HoldClock | null = null
let tidy: TabTidy | null = null

/**
 * A bot was deleted: forget its browser (views, partition data, relay secret, pending takeover, engine url).
 * Round 24's bot delete must call this (main/admin botDelete, before the engine profile is removed) — there is no
 * bot-lifecycle event on this branch to subscribe to. Safe to call for a bot that never used the browser.
 */
export async function forgetBotBrowser(profile: string): Promise<void> {
  if (!svc) return
  tidy?.forget(profile)
  await svc.forget(profile)
}

/**
 * "Where it works" switching the `browser` toolset goes through the same path as "Use the browser", so the toolset
 * and browser.cdp_url always change together (plan decision 7). Null until the browser started.
 */
export function browserPlaceSwitch(): ((profile: string, on: boolean) => Promise<void>) | null {
  return placeSwitch
}
let placeSwitch: ((profile: string, on: boolean) => Promise<void>) | null = null

/** The takeover tools' service for the app MCP (null until the browser started). */
export function browserTakeover(): TakeoverToolsService | null {
  return takeover
}

/** The IPC table; the service exists once startBrowser ran (before that every call fails plainly). */
export function wiredBrowserHandlers(): Record<string, (...args: never[]) => unknown> {
  return browserHandlers(() => svc ?? (() => { throw new LocalizedError('browser.notStarted') })())
}

/** The app window was hidden (closed to the menu bar) or shown again: explicit holds get their 2 min grace. */
export function browserWindowHidden(win?: BrowserWindow): void {
  // macOS also sends 'hide' when the window is merely covered by another one: only a real hide counts.
  if (win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()) return
  hold?.windowClosed()
}
export function browserWindowShown(): void {
  hold?.windowShown()
}

/** Dev only: NISSO_BROWSER_FIXTURES=<dir> serves `<host>.html` for https://<host>/… in the bot browsers. */
function fixtureSession(dir: string | undefined): ((ses: Session) => void) | undefined {
  if (!dir || app.isPackaged) return undefined
  return (ses) => {
    ses.protocol.handle('https', async (req) => {
      const host = new URL(req.url).hostname.replace(/[^a-z0-9.-]/gi, '')
      const html = await readFile(join(dir, `${host}.html`), 'utf8').catch(() => null)
      if (html !== null) return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      return net.fetch(req, { bypassCustomProtocolHandlers: true })
    })
  }
}

const isTakeoverTool = (name: unknown): boolean => typeof name === 'string' && /(^|[_.:-])request_takeover$/.test(name)

export async function startBrowser(s: Services, owner: () => BrowserWindow | null): Promise<void> {
  const userData = app.getPath('userData')
  const cfg: RelayConfig = loadRelayConfig(userData, app.isPackaged ? DEFAULT_RELAY_PORT : DEV_RELAY_PORT + devSlot() * 10)
  const save = () => saveRelayConfig(userData, cfg)
  const entry = (profile: string) => {
    const { entry: e, created } = relayProfile(cfg, profile)
    if (created) save()
    return e
  }
  const canRegister = app.isPackaged || appEnv('BROWSER_REGISTER') === '1'
  let relay: CdpRelay | null = null
  let portMoved = false

  hold = new HoldClock((p) => {
    relay?.syncHold(p)
    svc?.changed(p)
  })
  const fixtures = fixtureSession(appEnv('BROWSER_FIXTURES'))
  const manager = new BrowserManager({
    createView: (o) => new WebContentsView(o),
    createPopup: (o) => new BrowserWindow(o),
    createParking: () => new BrowserWindow({ show: false, paintWhenInitiallyHidden: true, width: 1280, height: 800 }),
    owner: () => {
      const w = owner()
      return w && !w.isDestroyed() ? w : null
    },
    fromPartition: (p) => session.fromPartition(p),
    downloadsDir: (p) => {
      const d = join(userData, 'browser', p, 'downloads')
      mkdirSync(d, { recursive: true })
      return d
    },
    onPersonInput: (p) => hold?.personInput(p),
    onChange: (p) => svc?.changed(p),
    onEvent: (p, t, m, params) => relay?.event(p, t, m, params),
    onTarget: (p, kind, info) => {
      if (kind === 'created') relay?.targetCreated(p, info)
      else if (kind === 'changed') relay?.targetChanged(p, info)
      else relay?.targetDestroyed(p, info.targetId)
    },
    setupSession: (ses) => {
      // Never a local file in a bot browser, however it is asked for.
      ses.protocol.handle('file', () => new Response('Forbidden', { status: 403 }))
      fixtures?.(ses)
    },
    askDialog: async (info, signal) => {
      const w = owner()
      const buttons = info.dialogType === 'alert' ? [tMain('common.ok')] : [tMain('common.ok'), tMain('common.cancel')]
      const o = { message: info.messageText ?? '', buttons, defaultId: 0, cancelId: buttons.length - 1, signal }
      return (await (w && !w.isDestroyed() ? dialog.showMessageBox(w, o) : dialog.showMessageBox(o))).response === 0
    },
    log: (m) => console.info(maskRelayUrl(m))
  })

  tidy = new TabTidy({
    close: (p) => manager.closeBotTabs(p),
    busy: (p) => hold?.isHeld(p) === true || !!takeover?.pending(p),
    running: (id) => s.chat.isRunning(id),
    jobRuns: (p) => jobRuns(p, { http: s.http, cronJobs: (x) => s.cron.cronJobs(x) }),
    waits: (p, since) => waitsForOwner(s.inbox.items(), p, since)
  })

  relay = await startCdpRelay({
    onCommand: (p) => tidy?.command(p),
    port: cfg.port,
    backend: {
      targets: (p) => manager.targets(p),
      send: (p, t, m, params) => manager.send(p, t, m, params),
      createTarget: (p, url, background) => manager.createTab(p, url, { background, byBot: true }),
      closeTarget: async (p, t) => manager.closeTab(p, t),
      activateTarget: (p, t) => manager.activate(p, t),
      still: (p) => manager.heldStill(p),
      version: () => {
        const ua = cleanUserAgent(session.defaultSession.getUserAgent())
        return { product: `Chrome/${process.versions.chrome}`, userAgent: ua }
      }
    },
    secrets: new SecretBook(() => Object.fromEntries(Object.entries(cfg.profiles).map(([p, e]) => [p, e.secret]))),
    browserIdOf: (p) => cfg.profiles[p]?.browserId,
    isHeld: (p) => hold?.isHeld(p) ?? false,
    // Off (or never turned on) in this app: the relay does not serve the profile, whatever url the engine still holds.
    enabledOf: (p) => cfg.profiles[p]?.enabled === true,
    onPortChange: (port) => {
      cfg.port = port
      portMoved = true
      save()
    }
  })
  const urlOf = (p: string) => relayUrl(relay!.port, entry(p).secret, entry(p).browserId)

  const admin = createAdmin(s.http)
  const deps: RegisterDeps = {
    run: engineRunner(),
    admin: { toolsets: (p) => admin.toolsets(p), setToolset: (n, on, p) => admin.setToolset(n, on, p) },
    readEnv: (p) => readProfileEnv(p, engineRunner())
  }

  // Which conversations run request_takeover right now (from the app's own chat stream).
  const running = new Map<string, Set<string>>()
  s.chat.on('event', (e: ChatEvent) => {
    const p = e.payload ?? {}
    const bot = s.chat.profileOf(e.storedId)
    if (bot !== undefined) {
      if (e.type === 'tool.start' && isBrowserTool(p.name)) tidy?.toolStart(bot, e.storedId, String(p.tool_id))
      else if (e.type === 'tool.complete') tidy?.toolEnd(bot, e.storedId, String(p.tool_id))
      else if (e.type === 'message.complete') tidy?.turnEnd(bot, e.storedId, p.status === 'error' || p.status === 'interrupted' || asksSomething(p.text))
    }
    if (e.type === 'tool.start' && isTakeoverTool(p.name) && p.tool_id !== undefined) {
      const set = running.get(e.storedId) ?? new Set<string>()
      set.add(String(p.tool_id))
      running.set(e.storedId, set)
    } else if (e.type === 'tool.complete' && p.tool_id !== undefined) {
      running.get(e.storedId)?.delete(String(p.tool_id))
    } else if (e.type === 'message.complete') running.delete(e.storedId)
  })

  takeover = new TakeoverService({
    file: new StateFile(join(userData, 'browser-takeovers.json')),
    inbox: s.inbox,
    pickSession: async (profile) => {
      const list = await s.chat.sessions({ profile }).catch(() => [])
      // Only this profile's running conversations: another bot's turn never gets this takeover's outcome.
      const live = [...running].filter(([id, ids]) => ids.size > 0 && s.chat.profileOf(id) === profile).map(([id]) => id)
      return list.find((x) => live.includes(x.id))?.id ?? (live.length === 1 ? live[0] : list[0]?.id)
    },
    deliver: async (req, outcome, text) => {
      // No new turn just to say it expired; where the app does not see the conversation, takeover_status answers.
      return req.sessionId ? tellConversation(s.chat, req.sessionId, text, { newTurn: outcome !== 'expired' }) : 'none'
    },
    // The asks' notification path (background.ts listens to it): a new takeover raises a notification too.
    notify: (items) => void s.asks.emit('items', items)
  })

  svc = new BrowserService({
    views: manager,
    hold,
    takeover,
    registrar: canRegister
      ? {
          read: (p) => readRegistration(p, urlOf(p), deps),
          set: (p, on) => setRegistration(p, urlOf(p), on, deps)
        }
      : null,
    stored: {
      get: (p) => cfg.profiles[p]?.enabled === true,
      set: (p, on) => {
        const e = entry(p)
        if ((e.enabled === true) === on) return
        if (on) e.enabled = true
        else delete e.enabled
        save()
      }
    },
    disconnect: (p) => relay?.disconnect(p),
    rotate: (p) => {
      const e = cfg.profiles[p]
      if (!e) return
      e.secret = crypto.randomBytes(32).toString('hex')
      save()
    },
    drop: (p) => {
      if (!cfg.profiles[p]) return
      delete cfg.profiles[p]
      save()
      try {
        rmSync(join(userData, 'browser', p), { recursive: true, force: true })
      } catch {
        /* best effort */
      }
    },
    profiles: () => Object.keys(cfg.profiles),
    log: (m) => console.warn(maskRelayUrl(m))
  })
  svc.on('changed', (st) => broadcaster.send(IPC.browserChanged, st))
  const service = svc
  placeSwitch = async (p, on) => {
    if (canRegister) {
      const st = await service.setEnabled(p, on)
      if (on && !st.enabled) throw new LocalizedError('browser.enableFailed')
      return
    }
    // Dev without registration: the toolset as before, the app's switch follows it (no browser.cdp_url is written).
    await admin.setToolset('browser', on, p)
    await service.setEnabled(p, on)
  }
  if (portMoved) {
    console.warn('Browser: the relay port moved; new secrets, every enabled profile is registered again.')
    void service.relayMoved()
  }
  takeover.on('changed', (p: string) => svc?.changed(p))

  app.on('before-quit', () => {
    tidy?.dispose()
    manager.dispose()
    hold?.dispose()
    takeover?.dispose()
    void relay?.stop().catch(() => undefined)
  })
  if (!canRegister) console.info('Browser: dev instance, the engine registration off (NISSO_BROWSER_REGISTER=1 with a throwaway HERMES_HOME to try it).')
}
