import fs from 'node:fs'
import os from 'node:os'
import { app } from 'electron'
import { createAdmin } from '../admin/admin'
import { createCronAdmin } from '../admin/cron'
import { botCreator } from '../bots/wiring'
import type { ChatService } from '../chat/service'
import { builtinLayout } from '../engine/paths'
import { readEngineState } from '../engine/state'
import type { Engine } from '../engine/types'
import { createHome } from '../home'
import type { EngineHttp } from '../engine-api/http'
import type { Importer } from '../importer/wiring'
import type { Prefs } from '../prefs'
import { StateFile } from '../state-file'
import type { EnginePackKind } from '../../shared/engine'
import { join } from 'node:path'
import { deviceCancel, devicePoll, deviceStart, saveKeyAndModel, useSubscription } from './providers'
import { useLocalModel } from './local-models'
import { createClaudeLogin } from './claude-login'
import { writeHindsightLlmFromMain } from '../engine/main-model'
import { gatewayActiveAgents, idleRestarter } from '../engine/idle-restart'
import { OnboardingService } from './service'
import { OnboardingStore } from './store'

type Install = (kinds: EnginePackKind[]) => Promise<void>

/** The engine IPC table owns installs (progress and engineInfo pushes); it binds itself here once it is built. */
let installer: Install | null = null
export function bindOnboardingInstaller(fn: Install): void {
  installer = fn
}

/** The app's one OnboardingService on the real services (prefs, built-in engine API, chat, kanban, bot creation). */
export function createOnboarding(o: { prefs: Prefs; engine: Engine; http: EngineHttp; chat: ChatService; importer: () => Importer | undefined }): OnboardingService {
  const userData = app.getPath('userData')
  const layout = builtinLayout(userData)
  const admin = createAdmin(o.http)
  const home = createHome(o.http)
  const restartWhenIdle = idleRestarter({ engine: o.engine, busy: () => o.chat.runningTurns() > 0 || (o.engine.mode === 'builtin' && gatewayActiveAgents(layout) > 0) })
  const svc = new OnboardingService({
    prefs: o.prefs,
    store: new OnboardingStore(new StateFile(join(userData, 'onboarding.json'))),
    soulHash: new StateFile(join(userData, 'onboarding-soul.json')),
    mainSoul: () => {
      try {
        return fs.readFileSync(join(layout.home, 'SOUL.md'))
      } catch {
        return null
      }
    },
    importOffered: () => o.importer()?.isOffered() ?? false,
    engine: () => o.engine,
    admin,
    saveKeyAndModel: (provider, key) =>
      saveKeyAndModel({ http: o.http, admin, layout: o.engine.mode === 'builtin' ? layout : null, memory: o.prefs.get().engine.memory === 'hindsight' }, provider, key),
    claude: createClaudeLogin({ configDir: layout.claudeConfigDir, home: os.homedir() }),
    useSubscription: (provider) => useSubscription({ http: o.http, admin }, provider),
    useLocal: (choice) => useLocalModel({ http: o.http, admin }, choice),
    device: {
      start: (provider) => deviceStart(o.http, provider),
      poll: (provider, sessionId) => devicePoll(o.http, provider, sessionId),
      cancel: (sessionId) => deviceCancel(o.http, sessionId)
    },
    installEngine: async (kinds) => {
      if (!installer) throw new Error('engine installer not ready')
      await installer(kinds)
    },
    // Review I4: the restart waits for an in-flight start and for no running turn (chat or gateway).
    hindsightReady: async () => {
      writeHindsightLlmFromMain(layout)
      void restartWhenIdle().catch((e) => console.warn('[onboarding] engine restart failed', e instanceof Error ? e.message : e))
    },
    engineInstalled: () => {
      const st = readEngineState(layout)
      return { core: st.core.active !== null, memory: st.memory.active !== null, memoryLocal: st.memoryLocal.active !== null }
    },
    relaunch: () => {
      app.relaunch()
      // quit, not exit: the before-quit handlers stop the built-in engine's children first.
      app.quit()
    },
    mkdir: async (p) => {
      await fs.promises.mkdir(p, { recursive: true })
    },
    team: {
      existing: async () => (await admin.profiles()).map((p) => p.name),
      createBot: botCreator({
        admin,
        cron: createCronAdmin(o.http),
        prefs: o.prefs,
        serverVersion: async () => String((await o.http.get<{ version?: string }>('/api/health'))?.version ?? ''),
        setAvatar: (p, url) => o.chat.setAvatar(p, url)
      })
    },
    firstTask: {
      chat: o.chat,
      createTask: (board, input) => home.createTask(board, input),
      firstBoard: async () => (await home.boards())[0]?.slug ?? null
    }
  })
  // Before any window asks for prefs: a re-run left by quitting ends as done (I2).
  svc.settle()
  return svc
}
