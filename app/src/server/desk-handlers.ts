import { homedir, userInfo } from 'node:os'
import { botDeleted } from '../core/sync/guard'
import { writeName, writeProf, type Handlers } from '../core/remote-handlers'
import type { CoreServices } from '../core/services'
import { createAdmin } from '../main/admin/admin'
import { createBot } from '../main/bots/create'
import { botWriteHandlers } from '../main/bots/handlers'
import type { Broadcaster } from '../main/broadcast'
import { docsHandlers } from '../main/docs/ipc'
import { createDocsService } from '../main/docs/service'
import { builtinLayout } from '../main/engine/paths'
import { createHome } from '../main/home'
import type { ClaudeLogin } from '../main/onboarding/claude-login'
import { providerHandlers } from '../main/onboarding/ipc'
import { deviceCancel, devicePoll, deviceStart, listProviderChoices, useSubscription } from '../main/onboarding/providers'
import { createAppPrefs, currentDocumentRoots } from '../main/prefs'
import { createSkillOps } from '../main/skills/skill-ops'
import { addVaultLogin } from '../main/vault/add'
import { createVaultCli, engineRunner } from '../main/vault/cli'
import { createVaultService, listProfiles } from '../main/vault/service'
import { CLAUDE_SUBSCRIPTION_PROVIDER, type AppPrefsPatch } from '../shared/admin'
import { LocalizedError } from '../shared/i18n/errors'
import { IPC } from '../shared/ipc'
import { MAIN_BOT } from '../shared/main-bot'
import { readFolderState } from '../shared/projects'
import type { VaultLoginInput } from '../shared/vault'
import { serverAppMcp } from './app-mcp'
import { appsHandlers } from '../main/apps/ipc'
import type { AppsService } from '../main/apps/service'
import { serverClaude } from './claude'
import { serverFiles } from './files'
import { scriptPty } from './script-pty'
import { moveToTrash } from './trash'

export interface DeskDeps {
  core: CoreServices
  apps: AppsService
  dataDir: string
  env: NodeJS.ProcessEnv
  broadcaster: Broadcaster
  /** Tests. */
  claude?: ClaudeLogin
  home?: string
  user?: string
  trash?: (path: string) => Promise<void>
}

const pick = (h: Handlers, keys: string[]): Handlers => Object.fromEntries(keys.map((k) => [k, h[k]]))

/**
 * What the Mac app's own view of this server does here besides a phone's calls (`DESK_RPCS`): the same modules as behind
 * the Mac's window, with what a server has in place of macOS. The phones' table (`remoteHandlers`) stays as it is.
 */
export function deskHandlers(d: DeskDeps): { handlers: Handlers; stop(): void } {
  const s = d.core
  const layout = builtinLayout(d.dataDir)
  const admin = createAdmin(s.http)
  const home = createHome(s.http)
  const appPrefs = createAppPrefs(
    s.prefs,
    { available: false, get: () => false, set: () => undefined },
    (lang) => d.broadcaster.send(IPC.language, lang),
    undefined,
    undefined,
    (p) => d.broadcaster.send(IPC.appPrefsChanged, prefsView(p))
  )
  /** The Mac sets this server up: the first-run wizard never opens here. */
  const prefsView = <T extends { onboardingStatus?: unknown }>(p: T): T => ({ ...p, onboardingStatus: 'done' })
  const skillOps = createSkillOps({ root: s.engine.home(), open: async () => 'not here' })
  const run = engineRunner(() => s.engine)
  const vault = createVaultService(
    createVaultCli(run),
    (input, profile) =>
      addVaultLogin(input, profile, scriptPty, () => {
        const c = s.engine.cliCommand?.() ?? null
        return c ? { file: c.file, args: [], env: c.env, cwd: c.cwd } : null
      }),
    listProfiles
  )
  const claude = d.claude ?? serverClaude(layout.claudeConfigDir)
  const root = d.home ?? homedir()
  const files = serverFiles(root, d.dataDir, currentDocumentRoots)
  const docs = createDocsService({
    home: root,
    places: () => files.places(),
    dataDir: d.dataDir,
    trash: d.trash ?? ((p) => moveToTrash(p)),
    sensitiveDirs: () => files.own,
    onChange: (c) => d.broadcaster.send(IPC.docChanged, c),
    onPresence: (path, bot) => d.broadcaster.send(IPC.docPresence, { path, bot })
  })
  const appMcp = serverAppMcp(d.dataDir, d.env, s.engine)
  const deps = { admin, cron: s.cron, prefs: s.prefs, guard: () => undefined }
  /** The bots' side tasks run on the main model's provider: that is written when the engine is asked to start. */
  const mainModel = (profile: string): void => {
    if (profile === MAIN_BOT) void s.engine.start().catch((e) => console.error('desk: the side tasks keep their model:', e instanceof Error ? e.message : e))
  }
  const providers = providerHandlers({ http: s.http, admin, profile: writeProf })
  const thenMain = (ch: string, at: number) => async (...a: unknown[]) => {
    const r = await providers[ch](...a)
    mainModel(String(a[at] ?? ''))
    return r
  }

  const handlers: Handlers = {
    // Until somebody gives a name, it is the name of the user that this server runs as: nobody's.
    [IPC.userName]: async () => (s.prefs.get().ownerName === (d.user ?? userInfo().username) ? '' : s.prefs.get().ownerName),
    [IPC.getAppPrefs]: async () => prefsView(appPrefs.get()),
    [IPC.setAppPrefs]: async (patch?: AppPrefsPatch) => prefsView(appPrefs.set(patch && typeof patch === 'object' ? patch : {})),

    ...providers,
    [IPC.modelAddKey]: thenMain(IPC.modelAddKey, 2),
    [IPC.modelUseLocal]: thenMain(IPC.modelUseLocal, 1),
    [IPC.onboardingProviders]: () => listProviderChoices(s.http, admin),
    [IPC.onboardingClaudeStatus]: () => claude.status(),
    [IPC.onboardingClaudeLogin]: () => claude.login(),
    [IPC.onboardingClaudeLoginCancel]: async () => claude.cancel(),
    [IPC.onboardingClaudeLoginUrl]: async () => claude.loginUrl(),
    [IPC.onboardingClaudeLoginCode]: async (code: unknown) => typeof code === 'string' && claude.submitCode(code),
    [IPC.onboardingDeviceStart]: (provider: unknown) => deviceStart(s.http, String(provider ?? '')),
    [IPC.onboardingDevicePoll]: (provider: unknown, id: unknown) => devicePoll(s.http, String(provider ?? ''), String(id ?? '')),
    [IPC.onboardingDeviceCancel]: (id: unknown) => deviceCancel(s.http, String(id ?? '')),
    [IPC.onboardingUseSubscription]: async (provider: unknown, profile?: unknown) => {
      const p = writeProf(profile)
      if (provider === CLAUDE_SUBSCRIPTION_PROVIDER && !(await claude.status()).loggedIn) throw new LocalizedError('onboarding.claudeNotLoggedIn')
      const r = await useSubscription({ http: s.http, admin }, String(provider ?? ''), p)
      mainModel(p)
      return r
    },
    [IPC.adminSetEnvKey]: async (key: string, value: string, profile?: string) => admin.setEnvKey(writeName(key), String(value ?? ''), writeProf(profile)),
    [IPC.adminDeleteEnvKey]: async (key: string, profile?: string) => admin.deleteEnvKey(writeName(key), writeProf(profile)),

    ...botWriteHandlers({
      deps,
      create: (input) => createBot(deps, { setAvatar: (p, url) => s.chat.setAvatar(p, url), appMcp }, input, (p) => d.broadcaster.send(IPC.botCreateProgress, p)),
      kanbanTasks: async (name) => {
        let n = 0
        for (const b of await home.boards()) for (const c of (await home.board(b.slug)).columns) n += c.tasks.filter((t) => t.assignee === name && t.status !== 'done' && t.status !== 'archived').length
        return n
      },
      afterDelete: (bot) => {
        botDeleted(bot)
        d.broadcaster.send(IPC.inboxChanged, s.inbox.items())
      }
    }),
    [IPC.adminRenameProfile]: async (bot: unknown, to: unknown) => {
      const from = writeProf(bot)
      const r = await admin.renameProfile(from, writeName(to))
      s.prefs.botRenamed(from.trim(), r.name)
      return r
    },

    [IPC.skillArchive]: async (profile?: string, name?: string) => skillOps.archive(writeProf(profile), writeName(name)),
    [IPC.skillCopy]: async (from?: string, name?: string, to?: string[], overwrite?: boolean) =>
      skillOps.copy(writeProf(from), writeName(name), Array.isArray(to) ? to.map((p) => writeProf(p)) : [], overwrite === true),

    [IPC.vaultAdd]: async (input: VaultLoginInput, profiles: string[]) =>
      vault.addKey(input && typeof input === 'object' ? input : ({} as VaultLoginInput), Array.isArray(profiles) ? profiles.map((p) => writeProf(p)) : []),
    [IPC.vaultSetAccess]: async (id: string, profile: string, on: boolean, password?: string, otp?: string | null) =>
      vault.setAccess(String(id ?? ''), writeProf(profile), on === true, typeof password === 'string' ? password : undefined, typeof otp === 'string' || otp === null ? otp : undefined),
    [IPC.vaultChangePassword]: async (id: string, password: string, otp?: string | null) =>
      vault.changePassword(String(id ?? ''), String(password ?? ''), (typeof otp === 'string' || otp === null ? otp : undefined) as string | null),
    [IPC.vaultRemove]: async (id: string) => vault.removeKey(String(id ?? '')),

    ...pick(appsHandlers(d.apps) as Handlers, [IPC.appsRename, IPC.appsRemove, IPC.appsSetVersion, IPC.appsServerStatus, IPC.appsServerRetry]),

    [IPC.projectsImportFolders]: async (v: unknown) => s.projects.importFolders(readFolderState(v)),
    [IPC.projectFolder]: async (id: unknown) => s.projects.ensureFolder(writeName(id)),
    [IPC.projectTakeDoc]: async (id: unknown, path: unknown) => s.projects.takeDoc(writeName(id), writeName(path)),
    [IPC.fsList]: (path: unknown, showHidden?: unknown) => files.listDir(String(path ?? ''), showHidden === true),
    [IPC.fsPlaces]: () => files.places(),
    [IPC.searchFiles]: (query: unknown) => files.search(String(query ?? '')),
    ...docsHandlers(docs, { places: () => files.places() }),
    [IPC.docsList]: async (path: unknown, showHidden?: unknown) => {
      const r = await docs.list(String(path ?? ''), showHidden === true)
      return { ...r, entries: r.entries.filter((e) => !files.own.includes(e.path)) }
    }
  }
  return { handlers, stop: () => (claude.cancel(), docs.stop()) }
}
