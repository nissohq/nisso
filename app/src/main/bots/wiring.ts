import { forgetBotBrowser } from '../browser/wiring'
import { app, BrowserWindow, dialog, shell } from 'electron'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { CreateBotInput, CreateBotResult } from '../../shared/bots'
import { LocalizedError } from '../../shared/i18n/errors'
import { IPC } from '../../shared/ipc'
import type { EngineAdmin } from '../admin/admin'
import type { CronAdmin } from '../admin/cron'
import { dialogParent } from '../edge/edge-window'
import { currentEngine } from '../engine/current'
import { broadcaster } from '../broadcast-electron'
import { registerAppMcp } from '../mcp/register'
import type { Prefs } from '../prefs'
import { appMcpGate, appMcpUrlFor } from './app-mcp'
import { createBot, type CreateExtras } from './create'
import { exportBot } from './delete'
import type { BotDeps } from './deps'
import { assertBotWritesAllowed, assertMockInDev } from './guard'
import { botName as name, botWriteHandlers } from './handlers'

interface Wiring {
  admin: EngineAdmin
  cron: CronAdmin
  prefs: Prefs
  /** `/api/health` version: the dev build writes bots only when the server says it is the mock. */
  serverVersion(): Promise<string>
  setAvatar(profile: string, dataUrl: string | null): Promise<void>
  /** Open kanban cards assigned to the bot (all boards). */
  kanbanTasks(name: string): Promise<number>
  /** After a delete: the home lists changed. */
  afterDelete?(bot: string): void
}

const depsOf = (w: Pick<Wiring, 'admin' | 'cron' | 'prefs' | 'serverVersion'>): BotDeps => ({
  admin: w.admin,
  cron: w.cron,
  prefs: w.prefs,
  guard: async () => {
    assertBotWritesAllowed(app.isPackaged === true, process.env)
    await assertMockInDev(app.isPackaged === true, w.serverVersion)
  }
})

/** How a new bot gets the app's own tools. */
export const appMcpExtras = (): CreateExtras['appMcp'] => ({ gate: appMcpGate(app.isPackaged === true, process.env), urlFor: appMcpUrlFor, register: (u, p) => registerAppMcp(u, p) })

/** createBot with the app's guards, app-MCP registration and progress push; shared by Bots and the 28 wizard's team step. */
export function botCreator(w: Pick<Wiring, 'admin' | 'cron' | 'prefs' | 'serverVersion' | 'setAvatar'>): (input: CreateBotInput) => Promise<CreateBotResult> {
  return (input) =>
    createBot(
      depsOf(w),
      {
        setAvatar: w.setAvatar,
        appMcp: appMcpExtras()
      },
      input,
      (p) => broadcaster.send(IPC.botCreateProgress, p)
    )
}

/** The round 24 bot IPC handlers (create, delete, pause/resume, gateway, export, lifecycle). */
export function botHandlers(w: Wiring): Record<string, (...args: any[]) => unknown> {
  const deps = (): BotDeps => depsOf(w)
  return {
    ...botWriteHandlers({
      deps: deps(),
      create: botCreator(w),
      kanbanTasks: w.kanbanTasks,
      afterDelete: w.afterDelete,
      beforeDelete: (profile) => forgetBotBrowser(profile)
    }),
    [IPC.botReveal]: (n: string) => {
      const bot = name(n)
      if (!/^[a-z0-9][a-z0-9_-]*$/i.test(bot)) throw new LocalizedError('bots.missingBot')
      shell.showItemInFolder(currentEngine().profileDir(bot))
    },
    [IPC.botExport]: async (n: string) =>
      exportBot(deps(), name(n), async (suggested) => {
        const win = dialogParent(BrowserWindow.getFocusedWindow(), BrowserWindow.getAllWindows())
        const opts = { defaultPath: join(app.getPath?.('downloads') ?? join(homedir(), 'Downloads'), suggested), filters: [{ name: 'tar.gz', extensions: ['gz'] }] }
        const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
        return r.canceled || !r.filePath ? null : r.filePath
      })
  }
}

/** All eight bot channels: the fallback (startup error) rejects them. */
export const BOT_CHANNELS = [IPC.botLifecycle, IPC.botPause, IPC.botResume, IPC.botGatewayStart, IPC.botCreate, IPC.botDeletePreview, IPC.botDelete, IPC.botExport, IPC.botReveal]
