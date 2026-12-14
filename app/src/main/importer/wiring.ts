import fs from 'node:fs'
import { join } from 'node:path'
import { readMachineId } from '../../core/homebase/machine-id'
import { readHomeStateDetailed, roleOf } from '../../core/homebase/state'
import type { MemoryBackend } from '../../shared/engine'
import type { ImportHindsight, ImportSource } from '../../shared/importer'
import { MAIN_BOT } from '../../shared/main-bot'
import type { EngineAdmin } from '../admin/admin'
import { findImportSources } from '../engine/import-sources'
import { builtinLayout } from '../engine/paths'
import type { Engine } from '../engine/types'
import { HindsightClient } from '../hindsight/client'
import { coreRunCli, coreTakesImports } from '../memory/sink'
import { markImportedPersona } from '../onboarding/soul-mark'
import { stateFilesFrozen, StateFile } from '../state-file'
import { createBotMap, type BotMap } from './bot-map'
import { ImportGate } from './gate'
import { createHelper } from './helper'
import { ImportRun, type RunDeps } from './run'
import { hasBot } from './steps'

export interface ImporterOptions extends Pick<RunDeps, 'http' | 'cron' | 'createBot' | 'appMcp'> {
  userData: string
  /** `importerScriptDir(app)`. */
  scriptDir: string
  /** The app's own. */
  engine: Engine
  admin: EngineAdmin
  /** The memory in use, once the choice of it is final. */
  backend(): Promise<MemoryBackend>
  /** The start found two homes, or cannot tell which one is it. */
  conflict(): boolean
}

/** The app's one import, on the real engine. */
export interface Importer {
  run: ImportRun
  map: BotMap
  gate: ImportGate
  /** Why nothing can be brought over now, as an error code, or null. */
  refusal(): string | null
  /** Whether there is something to bring over here. */
  isOffered(): boolean
  /** The agent had a bot that was deleted since. */
  isGone(s: ImportSource, agent: string): boolean
  /** It has the bot that an earlier import made for it. */
  hasBot(s: ImportSource, agent: string): boolean
  /** The engine here does not know how to take memories from an import yet. */
  isMemoryTooOld(): boolean
  hindsight(s: ImportSource, agents: string[]): Promise<Record<string, ImportHindsight>>
}

export function createImporter(o: ImporterOptions): Importer {
  const { engine, userData } = o
  const layout = builtinLayout(userData)
  const helper = createHelper(layout, o.scriptDir)
  const map = createBotMap(new StateFile(join(userData, 'import-bots.json')))
  const soulFile = new StateFile(join(userData, 'onboarding-soul.json'))
  let starts = 0
  const isUp = () => !gate.isUpdating && (engine.servePid?.() ?? null) !== null
  const wake = () => {
    if (isUp()) void run.resume()
  }

  const run: ImportRun = new ImportRun({
    ...{ layout, map, helper, http: o.http, cron: o.cron, createBot: o.createBot, appMcp: o.appMcp, backend: o.backend },
    admin: {
      ...o.admin,
      // Marked first: a crash between the two must not leave a persona that the wizard takes for its own.
      saveSoul: async (bot, text) => {
        if (bot === MAIN_BOT) markImportedPersona(soulFile, text)
        await o.admin.saveSoul(bot, text)
      }
    },
    journal: new StateFile(join(userData, 'import-run.json')),
    findSources: () => findImportSources(),
    engineUp: async () => isUp(),
    engineStarts: () => starts,
    engineStops: () => engine.serveStops?.() ?? 0,
    runCli: coreRunCli(layout, 300_000),
    hindsight: async (bot) => {
      const config = await engine.hindsight(bot)
      return { client: new HindsightClient(async () => config), bankId: config.bankId }
    },
    // The engine's home is in there, but not before the engine was installed.
    freeSpace: async () => {
      const disk = await fs.promises.statfs(userData)
      return disk.bavail * disk.bsize
    }
  })
  const gate: ImportGate = new ImportGate({ status: () => run.state().status, onFree: wake })
  engine.onServe?.(() => {
    if ((engine.servePid?.() ?? null) !== null) starts++
    wake()
  })
  wake()

  const refusal = () => {
    if (gate.isMoving || stateFilesFrozen()) return 'importer.moving'
    const { state, corrupt } = readHomeStateDetailed(join(userData, 'homebase'))
    if (corrupt || o.conflict()) return 'importer.homeUnclear'
    return roleOf(state, readMachineId(userData) ?? '') === 'home' ? null : 'importer.notHome'
  }
  return {
    ...{ run, map, gate, refusal },
    isOffered: () => refusal() === null && run.sources().length > 0,
    isGone: (s, agent) => {
      const bot = map.get(s, agent)
      return map.isGone(s, agent) || (bot !== null && !hasBot({ layout }, bot))
    },
    hasBot: (s, agent) => !map.isGone(s, agent) && hasBot({ layout }, map.get(s, agent)),
    isMemoryTooOld: () => coreTakesImports(layout) === false,
    hindsight: (s, agents) => helper.hindsight(s, agents)
  }
}
