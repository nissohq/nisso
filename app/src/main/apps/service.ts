import path from 'node:path'
import { EventEmitter } from 'node:events'
import { tMain } from '../i18n'
import type { AppVersion, PublishedApp, PublishedAppView } from '../../shared/apps'
import type { DocumentRoot } from '../../shared/admin'
import type { StateFile } from '../state-file'
import { startAppsServer, type AppsServer } from './server'
import { askService, type LiveAsk, type LiveAnswer, type LiveSource } from '../../core/sync/live'
import fs from 'node:fs'
import type { InboxItem } from '../../shared/inbox'
import type { InboxStore } from '../inbox/store'
import type { AppToolsService, BotApp } from '../mcp/app-tools'
import { isServicePort, PublishedAppsStore, PublishError, type PublishInput } from './store'
import { createAppWindows, type AppWindowsDeps } from './windows'
import type { DesktopInstaller } from './desktop'
import { currentEngine } from '../engine/current'

export interface AppsServiceOptions {
  /** userData/published-apps */
  dir: string
  file: StateFile
  engineHome?: string
  now?: () => number
  /** Electron side: a sandboxed BrowserWindow, and the checked external opener. */
  createWindow: AppWindowsDeps['create']
  openExternal: (url: string) => void
  /** inbox: a published app is an info item there. */
  inbox: Pick<InboxStore, 'upsertExternal'>
  /** `~/Applications/<Title>.app` bundles (the real one is built in index/services; tests inject a temp dir). */
  desktop: DesktopInstaller
  /** A PNG of the page at that url (hidden window), or null. */
  capture?: (url: string) => Promise<Buffer | null>
  /** The user's document folders (prefs); bots may publish from these. */
  documentRoots?: () => readonly DocumentRoot[]
  port?: number
  port0?: boolean
  /** False: this machine's own address is of no use to the owner, so nobody is given it. */
  localLinks?: boolean
}

/** Folders a bot may publish from: its profile folder, the shared scratch, and every document root. */
export function publishRoots(profile: string, engineHome: string, documentRoots: readonly string[] = []): string[] {
  const own = profile === 'default' || profile === 'unknown' ? path.join(engineHome, 'workspace') : path.join(engineHome, 'profiles', profile)
  return [own, path.join(engineHome, 'cache', 'scratch'), ...documentRoots]
}

/** Published apps: the store, the loopback server, and the app windows. Emits 'changed' and 'removed'(slug). */
export class AppsService extends EventEmitter implements AppToolsService {
  readonly store: PublishedAppsStore
  private server: AppsServer | null = null
  private serverError: string | null = null
  private readonly windows: ReturnType<typeof createAppWindows>

  constructor(private readonly o: AppsServiceOptions) {
    super()
    const home = o.engineHome ?? currentEngine().home()
    this.store = new PublishedAppsStore({ root: o.dir, file: o.file, roots: (p) => publishRoots(p, home, (o.documentRoots?.() ?? []).map((r) => r.path)), now: o.now })
    this.store.on('changed', () => this.emit('changed'))
    this.store.on('removed', (slug: string) => this.emit('removed', slug))
    this.windows = createAppWindows({
      create: o.createWindow,
      find: (slug) => this.store.get(slug) ?? null,
      urlFor: (slug, v) => this.server?.urlFor(slug, v) ?? null,
      openExternal: o.openExternal
    })
  }

  /** Why the server is not up (a Hungarian sentence), or null. The page shows it with a retry button. */
  serverStatus(): { error: string | null } {
    return { error: this.serverError }
  }

  /** Never throws: a busy port is logged and kept as an error state until `retryServer`. */
  async start(): Promise<void> {
    if (this.server) return
    try {
      await this.listen()
      this.serverError = null
    } catch (e) {
      this.serverError = e instanceof Error ? e.message : tMain('errors.apps.serverFailed')
      console.warn('Published apps server failed:', this.serverError)
    }
    this.emit('changed')
  }

  retryServer(): Promise<void> {
    return this.start()
  }

  private async listen(): Promise<void> {
    this.server = await startAppsServer({
      port: this.o.port,
      port0: this.o.port0,
      resolve: (slug, v) => {
        const a = this.store.get(slug)
        if (!a) return null
        const n = v ?? a.currentVersion
        return a.versions.some((x) => x.n === n) ? this.store.versionDir(slug, n) : null
      },
      service: (slug, v) => {
        const a = this.store.get(slug)
        const it = a?.versions.find((x) => x.n === (v ?? a.currentVersion))
        return !it?.away && isServicePort(it?.service) ? it.service : null
      },
      elsewhere: (slug, v) => {
        const a = this.store.get(slug)
        const it = a?.versions.find((x) => x.n === (v ?? a.currentVersion))
        return it?.away ? async (ask) => (await this.other?.({ ...ask, slug, createdAt: it.createdAt })) ?? null : null
      }
    })
  }

  private other: LiveSource | null = null

  /** The other machine, for the live data of the apps whose service runs there; null: there is none. */
  setOther(source: LiveSource | null): void {
    this.other = source
  }

  /** The other machine's page asks a service of this one: only the one that this version was published with here. */
  async serveLive(ask: LiveAsk): Promise<LiveAnswer | null> {
    const v = this.store.get(ask.slug)?.versions.find((x) => x.createdAt === ask.createdAt && !x.away)
    return v && isServicePort(v.service) ? askService(v.service, ask) : null
  }

  /** Pending background thumbnails (tracked so stop() and tests can await them instead of polling). */
  private readonly snapshots = new Set<Promise<void>>()

  /** Resolves when every background thumbnail started so far has finished. */
  async settled(): Promise<void> {
    while (this.snapshots.size) await Promise.allSettled([...this.snapshots])
  }

  async stop(): Promise<void> {
    await this.settled()
    await this.server?.stop()
    this.server = null
  }

  /** The loopback port of the apps server, or null while it is not up. */
  port(): number | null {
    return this.server?.port ?? null
  }

  urlFor(slug: string, version?: number): string | null {
    return this.server?.urlFor(slug, version) ?? null
  }

  private linkFor(slug: string): string | null {
    return this.o.localLinks === false ? null : this.urlFor(slug)
  }

  open(slug: string, version?: number): void {
    this.windows.open(slug, version)
  }

  /** `<scheme>://apps/<slug>` (current or legacy scheme); false when it is not an app url. */
  openUrl(raw: string): boolean {
    return this.windows.openUrl(raw)
  }

  publish(input: PublishInput): Promise<{ app: PublishedApp; version: AppVersion }> {
    return this.store.publish(input)
  }

  // ---- bot tools (AppToolsService) ----

  async publishApp(profile: string, input: { path: string; title: string; slug?: string; note?: string; service?: number }): Promise<{ slug: string; title: string; version: number; url: string | null }> {
    if (profile === 'unknown') throw new PublishError('apps.unknownBot')
    const { app, version } = await this.store.publish({ profile, ...input })
    const item: InboxItem = {
      key: `app:${app.slug}:v${version.n}`,
      kind: 'app',
      title: app.title,
      who: profile,
      summary: version.note || app.title,
      at: version.createdAt,
      app: { slug: app.slug, title: app.title, version: version.n }
    }
    try {
      this.o.inbox.upsertExternal(item)
    } catch (e) {
      console.error('Published app inbox item failed:', e instanceof Error ? e.message : e)
    }
    const snap = this.snapshot(app.slug, version.n)
    this.snapshots.add(snap)
    void snap.finally(() => this.snapshots.delete(snap))
    return { slug: app.slug, title: app.title, version: version.n, url: this.linkFor(app.slug) }
  }

  listApps(profile: string): BotApp[] {
    return this.store
      .list()
      .filter((a) => a.profile === profile)
      .map((a) => ({ slug: a.slug, title: a.title, version: a.currentVersion, url: this.linkFor(a.slug), updated_at: new Date(a.updatedAt * 1000).toISOString() }))
  }

  async unpublishApp(profile: string, slug: string): Promise<void> {
    await this.store.unpublish(profile, slug)
    await this.o.desktop.uninstall(slug).catch(() => undefined)
  }

  // ---- desktop app (Applications folder) ----

  isInstalled(slug: string): boolean {
    return this.o.desktop.isInstalled(slug)
  }

  /** Builds `<Title>.app`; its icon is the app's icon.png, else the thumbnail, else the engine icon. */
  async installDesktop(slug: string): Promise<void> {
    const a = this.store.get(slug)
    if (!a) throw new PublishError('apps.gone')
    const own = path.join(this.store.versionDir(slug, a.currentVersion), 'icon.png')
    const thumb = this.store.thumbnailPath(slug, a.currentVersion)
    const icon = [own, thumb].find((f) => fs.existsSync(f)) ?? null
    await this.o.desktop.install({ slug, title: a.title }, icon)
    this.emit('changed')
  }

  /** How many installed launchers still carry the old bundle-id prefix or open the old scheme (0 before a rename). */
  legacyLaunchers(): number {
    // Only the ones `relaunchers` can rebuild: an orphan bundle (app gone) must not keep the row visible.
    return this.o.desktop.legacySlugs().filter((slug) => this.store.get(slug)).length
  }

  /** "Update launchers": reinstalls exactly the legacy launchers with the current prefix and scheme. A legacy
   * bundle whose app is gone from the store is left as it is (nothing to rebuild it from). */
  async relaunchers(): Promise<{ rewritten: number }> {
    let rewritten = 0
    for (const slug of this.o.desktop.legacySlugs()) {
      if (!this.store.get(slug)) continue
      await this.installDesktop(slug)
      rewritten++
    }
    return { rewritten }
  }

  async uninstallDesktop(slug: string): Promise<void> {
    await this.o.desktop.uninstall(slug)
    this.emit('changed')
  }

  /** Shows the installed bundle in Finder (to drag it into the Dock). */
  revealDesktop(slug: string): void {
    if (!this.o.desktop.reveal(slug)) throw new PublishError('apps.desktopNotInstalled')
  }

  /** The user's delete: app, versions, and the desktop bundle. */
  async removeApp(slug: string): Promise<void> {
    await this.store.remove(slug)
    await this.o.desktop.uninstall(slug).catch(() => undefined)
  }

  /** Thumbnail of a version, taken in the background (never blocks or fails the publish). */
  private async snapshot(slug: string, n: number): Promise<void> {
    const url = this.urlFor(slug, n)
    if (!this.o.capture || !url) return
    try {
      const png = await this.o.capture(url)
      if (!png || !this.store.get(slug)?.versions.some((v) => v.n === n)) return
      await fs.promises.writeFile(this.store.thumbnailPath(slug, n), png)
      this.emit('changed')
    } catch (e) {
      console.error('Published app thumbnail failed:', e instanceof Error ? e.message : e)
    }
  }

  /** The page's list: newest first, with url, thumbnail (data url) and desktop-install state. */
  async views(): Promise<PublishedAppView[]> {
    const apps = this.store.list().sort((a, b) => b.updatedAt - a.updatedAt)
    return Promise.all(
      apps.map(async (a) => {
        let thumbnail: string | null = null
        try {
          thumbnail = `data:image/png;base64,${(await fs.promises.readFile(this.store.thumbnailPath(a.slug, a.currentVersion))).toString('base64')}`
        } catch {
          /* no thumbnail (yet) */
        }
        return { ...a, url: this.linkFor(a.slug), thumbnail, installed: this.isInstalled(a.slug) }
      })
    )
  }
}
