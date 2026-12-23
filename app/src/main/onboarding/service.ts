import { botLabel, MAIN_BOT, MAIN_BOT_NAME } from '../../shared/main-bot'
import { EventEmitter, once } from 'node:events'
import path from 'node:path'
import { isMemoryBackend, type EnginePackKind, type MemoryBackend } from '../../shared/engine'
import { LocalizedError } from '../../shared/i18n/errors'
import {
  isStepId,
  STEP_IDS,
  TEAM_TEMPLATE_IDS,
  TONES,
  type AdvancePayload,
  type AdvanceResult,
  type ClaudeStatus,
  type DeviceCodeStart, type LocalModelChoice,
  type DeviceCodeStatus,
  type OnboardingDraft,
  type OnboardingState,
  type StepId,
  type TeamTemplateId,
  type Tone
} from '../../shared/onboarding'
import type { createAdmin } from '../admin/admin'
import type { Engine } from '../engine/types'
import { validDocumentRoots, validOwnerName, type Prefs } from '../prefs'
import { nextStep, prevStep, STEPS } from './machine'
import type { ClaudeLogin } from './claude-login'
import { CLAUDE_SUBSCRIPTION_PROVIDER } from '../../shared/admin'
import { runFirstTask, type FirstTaskDeps } from './first-task'
import { buildSoul } from './soul'
import { readSoulMark, sha256, type SoulMarkFile } from './soul-mark'
import { createTeam, type TeamDeps } from './team'
import type { OnboardingStore, StoredOnboarding } from './store'

export { markImportedPersona } from './soul-mark'

export interface OnboardingDeps {
  prefs: Prefs
  store: OnboardingStore
  /** The engine the app runs on now (a mode change takes effect after a relaunch). */
  engine: () => Engine
  admin: Pick<ReturnType<typeof createAdmin>, 'saveSoul' | 'soul' | 'modelInfo' | 'profiles' | 'renameProfile'>
  /** userData/onboarding-soul.json (I5: a hand edit is never overwritten unasked, nor is an imported persona). */
  soulHash?: SoulMarkFile
  /** The main bot's SOUL.md as it is on the disk; null without one. */
  mainSoul?: () => Buffer | null
  /** Whether there is another assistant here to bring things over from. Without this: never. */
  importOffered?: () => boolean
  saveKeyAndModel: (provider: string, key: string) => Promise<{ provider: string; model: string }>
  /** Built-in: the engine's own Claude login (claude-login.ts). */
  claude?: Pick<ClaudeLogin, 'status' | 'login' | 'cancel' | 'loginUrl' | 'submitCode'>
  /** Built-in: a signed-in subscription provider becomes the main model (providers.ts useSubscription). */
  useSubscription?: (provider: string) => Promise<{ provider: string; model: string }>
  /** Built-in: a model on a local server becomes the main model (local-models.ts). */
  useLocal?: (choice: LocalModelChoice) => Promise<{ provider: string; model: string }>
  /** Built-in: the engine's device-code sign-in (ChatGPT). */
  device?: {
    start(provider: string): Promise<DeviceCodeStart>
    poll(provider: string, sessionId: string): Promise<DeviceCodeStatus>
    cancel(sessionId: string): Promise<void>
  }
  installEngine: (kinds: EnginePackKind[]) => Promise<void>
  /** Review I5: Hindsight's pack is in and the choice was just saved: its LLM config, and a restart of a running
   * engine so Hindsight starts. */
  hindsightReady?: () => Promise<void> | void
  /** `memoryLocal` (the local embedder pack) may be absent in older callers: counted as not installed. */
  engineInstalled: () => { core: boolean; memory: boolean; memoryLocal?: boolean }
  relaunch: () => void
  mkdir: (p: string) => Promise<void>
  /** Built-in team creation (24's createBot). */
  team?: TeamDeps
  /** The first message, its reply, and the welcome card. */
  firstTask?: FirstTaskDeps
}

/** Bot-facing (English) welcome card. Own decision, spec §9. */
const WELCOME_TITLE = 'Getting started: review my documents folder and suggest 3 ideas'
const welcomeBody = (docs: string | null): string =>
  [
    docs ? `Look through my documents folder (${docs}).` : 'Look through my documents folder.',
    'Then suggest 3 concrete ideas for how you could help me this week, each in one or two sentences.',
    'Ask me which one to start with.'
  ].join(' ')

const MAX_NAME = 60
const MAX_BUSINESS = 300

const fail = (code: string): never => {
  throw new LocalizedError(code)
}

function finishRerun(prefs: Pick<Prefs, 'setOnboardingStatus'>, store: Pick<OnboardingStore, 'clear'>): void {
  prefs.setOnboardingStatus('done')
  store.clear()
}

/** A re-run left by quitting ends as done. Works on the files alone, so startup can run it before anything reads the
 * status (the engine-home writers, the App gate). A first run in progress is left alone. */
export function settleAbandonedRerun(prefs: Pick<Prefs, 'get' | 'setOnboardingStatus'>, store: Pick<OnboardingStore, 'read' | 'clear'>): void {
  const p = prefs.get()
  // Without the built-in engine (a re-run on an engine the app no longer uses) it stays open: that run sets it up.
  if (p.onboarding.status === 'in-progress' && p.engine.mode !== null && store.read().rerun) finishRerun(prefs, store)
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/**
 * The first-run wizard (28) on the main side: validates each step, writes the app's own settings and the built-in
 * engine's (SOUL, name, key and model through its API). API keys only pass through `saveKey`: never stored here, in onboarding.json, prefs or logs.
 */
export class OnboardingService extends EventEmitter {
  /** A key was saved (or an OAuth sign-in finished) in this app session. */
  private modelDone = false
  /** The provider the key was saved for in this app session (the memory-local decision). */
  private modelProvider: string | null = null
  private installing: Promise<void> | null = null
  private resumed = false
  /** The user chose Hindsight and its pack is still downloading: the choice is saved only once it is installed. */
  private pendingHindsight = false
  private memoryNotice: 'hindsightFailed' | null = null
  /** Sessions in which the main assistant gave its first complete reply (this app session). */
  private readonly replied = new Set<string>()

  /** The first-task session that timed out: a retry waits on it instead of sending again (M4). */
  private pendingFirst: string | null = null
  /** One call at a time for advance/back/restart/cancel (M8): two team submits must not both create bots. */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly d: OnboardingDeps) {
    super()
    // A reply that lands after the 60 s timeout still counts for the retry.
    d.firstTask?.chat.on('event', (e: { storedId?: string; type?: string }) => {
      if (e?.type === 'message.complete' && e.storedId && e.storedId === this.pendingFirst) this.replied.add(e.storedId)
    })
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn)
    this.queue = run.catch(() => undefined)
    return run
  }

  // ---------- state ----------

  private stored(): StoredOnboarding {
    return this.d.store.read()
  }

  /** Steps that are not offered now. */
  private skipped(): StepId[] {
    return this.d.importOffered?.() ? [] : ['import']
  }

  /** The main bot's SOUL.md is the one that an import wrote, untouched since. */
  private hasImportedPersona(): boolean {
    const { imported } = readSoulMark(this.d.soulHash)
    const soul = typeof imported === 'string' ? this.d.mainSoul?.() : null
    return !!soul && sha256(soul) === imported
  }

  /** The memory in use, once it is final: a Hindsight that was chosen is in, or it has failed. */
  async memoryBackend(): Promise<MemoryBackend> {
    while (this.pendingHindsight) await once(this, 'state')
    return this.d.prefs.get().engine.memory
  }

  /** The stored step, moved onto the list. A run stored past the engine step without the built-in engine chosen (by a
   * version that could use another one) goes back to it: the later steps need the engine it installs. */
  private stepOf(s: StoredOnboarding, skip = this.skipped()): StepId {
    if (s.chosenMode !== 'builtin' && STEPS.indexOf('mode') < STEP_IDS.indexOf(s.step)) return 'mode'
    if (STEPS.includes(s.step) && !skip.includes(s.step)) return s.step
    const n = nextStep(s.step, skip)
    return n === 'done' ? STEPS[STEPS.length - 1] : n
  }

  private build(s: StoredOnboarding = this.stored()): OnboardingState {
    const skip = this.skipped()
    return {
      status: this.d.prefs.get().onboarding.status,
      step: this.stepOf(s, skip),
      steps: STEPS.filter((x) => !skip.includes(x)),
      draft: { ...s.draft, team: [...s.draft.team] },
      teamCreated: (s.teamCreated ?? []).map((c) => c.id),
      rerun: s.rerun === true,
      memoryNotice: this.memoryNotice,
      importedPersona: this.hasImportedPersona()
    }
  }

  async state(): Promise<OnboardingState> {
    return this.build()
  }

  private changed(): OnboardingState {
    const st = this.build()
    this.emit('state', st)
    return st
  }

  // ---------- navigation ----------

  back(): Promise<OnboardingState> {
    return this.serial(async () => this.backNow())
  }

  private backNow(): OnboardingState {
    this.d.claude?.cancel()
    const s = this.stored()
    const skip = this.skipped()
    const prev = prevStep(this.stepOf(s, skip), skip)
    if (prev) this.d.store.write({ ...s, step: prev })
    return this.changed()
  }

  /** The Settings re-run: back to the first step, the built-in engine counting as chosen.
   * Prefilled: memory from prefs, name/tone/business from the stored draft (an unfinished run) or the defaults. Nothing is
   * written anywhere but the app's own prefs status and onboarding.json until the user goes through the steps again. */
  restart(): Promise<OnboardingState> {
    return this.serial(async () => {
      // Only a finished wizard is re-run (a first run in progress is not reset from Settings).
      if (this.d.prefs.get().onboarding.status !== 'done') fail('onboarding.wrongStep')
      const s = this.stored()
      const prefs = this.d.prefs.get()
      // The name it has now; without one of its own, what an earlier run was given.
      const current = await this.mainName()
      const assistantName = current && current !== MAIN_BOT_NAME ? current : s.draft.assistantName
      this.d.store.write({
        step: STEPS[0],
        draft: { ...s.draft, assistantName, memory: prefs.engine.memory, team: [], firstMessage: null },
        chosenMode: 'builtin',
        rerun: true
      })
      this.d.prefs.setOnboardingStatus('in-progress')
      return this.changed()
    })
  }

  /** Leave the setup (I2): only a re-run can be left; the status goes back to done. What earlier steps already
   * saved stays (each was the user's own Next). */
  cancel(): Promise<OnboardingState> {
    return this.serial(async () => {
      if (!this.stored().rerun || this.d.prefs.get().onboarding.status !== 'in-progress') fail('onboarding.wrongStep')
      this.finishRerun()
      return this.changed()
    })
  }

  /** Leaving a re-run is not a finish: no 'finished' event, so nothing is written into the engine home. */
  private finishRerun(): void {
    finishRerun(this.d.prefs, this.d.store)
  }

  /** At start, before any window (I2): a re-run left by quitting does not reopen the wizard for a done user. */
  settle(): void {
    settleAbandonedRerun(this.d.prefs, this.d.store)
  }

  /** Startup hook: an interrupted built-in install (relaunch, crash) starts again. Once per app session. */
  async resume(): Promise<void> {
    if (this.resumed) return
    this.resumed = true
    const s = this.stored()
    if (this.d.prefs.get().onboarding.status !== 'in-progress' || s.chosenMode !== 'builtin') return
    const have = this.d.engineInstalled()
    // A Hindsight choice whose pack had not arrived before the relaunch is still pending (prefs say nisso until then).
    const hs = s.draft.memory === 'hindsight' && !have.memory
    if (hs) this.pendingHindsight = true
    if ((have.core && !hs) || this.installing) return
    this.startInstall(hs)
  }

  /** `hindsight`: the memory backend is Hindsight, so its pack comes too; the choice is saved only when it is in
   * (review I5). Runs after an install in flight. */
  private startInstall(hindsight: boolean): void {
    const have = this.d.engineInstalled()
    const kinds: ('core' | 'memory')[] = hindsight ? (have.core ? ['memory'] : ['core', 'memory']) : ['core']
    const prev = this.installing ?? Promise.resolve()
    const run: Promise<void> = prev
      .then(() => this.d.installEngine(kinds))
      .then(
        () => (hindsight ? this.hindsightSettled(true) : undefined),
        (e) => {
          // The renderer shows install errors through engineInfo/onEngineProgress; only the code is logged here.
          console.warn('[onboarding] engine install failed', errText(e).slice(0, 200))
          return hindsight ? this.hindsightSettled(false) : undefined
        }
      )
      .finally(() => {
        if (this.installing === run) this.installing = null
      })
    this.installing = run
  }

  /** The Hindsight download ended: saved as the backend when its pack is in; else Nisso memory stays, with a notice. */
  private async hindsightSettled(ok: boolean): Promise<void> {
    if (!this.pendingHindsight) return // the user picked something else meanwhile
    this.pendingHindsight = false
    if (ok && this.d.engineInstalled().memory) {
      this.d.prefs.setEngineMemory('hindsight')
      try {
        await this.d.hindsightReady?.()
      } catch (e) {
        console.warn('[onboarding] Hindsight start after install failed', errText(e).slice(0, 200))
      }
      this.changed()
      return
    }
    const s = this.stored()
    if (s.draft.memory === 'hindsight') this.d.store.write({ ...s, draft: { ...s.draft, memory: 'nisso' } })
    this.memoryNotice = 'hindsightFailed'
    this.changed()
  }

  // ---------- the key (built-in only; passes through) ----------

  async saveKey(provider: string, key: string): Promise<{ provider: string; model: string }> {
    const s = this.stored()
    if (this.d.engine().mode !== 'builtin' || this.d.prefs.get().onboarding.status === 'done') fail('onboarding.wrongStep')
    if (this.stepOf(s) !== 'model') fail('onboarding.wrongStep')
    const k = typeof key === 'string' ? key : ''
    try {
      const r = await this.d.saveKeyAndModel(String(provider ?? ''), k)
      this.modelDone = true
      this.modelProvider = r.provider
      return { provider: r.provider, model: r.model }
    } catch (e) {
      // A localized code carries no key; anything else may echo the request, so it is replaced.
      const msg = errText(e)
      const trimmed = k.trim()
      if (e instanceof LocalizedError && (!trimmed || !msg.includes(trimmed))) throw e
      throw new LocalizedError('onboarding.keySaveFailed')
    }
  }

  // ---------- subscription sign-in (built-in only, model step only) ----------

  private onModelStep(): void {
    const s = this.stored()
    if (this.d.engine().mode !== 'builtin' || this.d.prefs.get().onboarding.status === 'done') fail('onboarding.wrongStep')
    if (this.stepOf(s) !== 'model') fail('onboarding.wrongStep')
  }

  private claudeLogin_(): NonNullable<OnboardingDeps['claude']> {
    this.onModelStep()
    return this.d.claude ?? fail('onboarding.wrongStep')
  }

  async claudeStatus(): Promise<ClaudeStatus> {
    return this.claudeLogin_().status()
  }

  async claudeLogin(): Promise<ClaudeStatus> {
    return this.claudeLogin_().login()
  }

  claudeLoginCancel(): void {
    this.d.claude?.cancel()
  }

  claudeLoginUrl(): string | null {
    return this.d.claude?.loginUrl() ?? null
  }

  claudeLoginCode(code: string): boolean {
    this.onModelStep()
    return typeof code === 'string' && (this.d.claude?.submitCode(code) ?? false)
  }

  async deviceStart(provider: string): Promise<DeviceCodeStart> {
    this.onModelStep()
    return (this.d.device ?? fail('onboarding.wrongStep')).start(provider)
  }

  async devicePoll(provider: string, sessionId: string): Promise<DeviceCodeStatus> {
    this.onModelStep()
    return (this.d.device ?? fail('onboarding.wrongStep')).poll(provider, sessionId)
  }

  async deviceCancel(sessionId: string): Promise<void> {
    await this.d.device?.cancel(sessionId)
  }

  /** A signed-in subscription becomes the main model; the Claude one needs the engine's own Claude login first. */
  async useSubscription(provider: string): Promise<{ provider: string; model: string }> {
    this.onModelStep()
    const use = this.d.useSubscription ?? fail('onboarding.wrongStep')
    if (provider === CLAUDE_SUBSCRIPTION_PROVIDER && !(await this.claudeLogin_().status()).loggedIn) fail('onboarding.claudeNotLoggedIn')
    const r = await use(String(provider ?? ''))
    this.modelDone = true
    this.modelProvider = r.provider
    return r
  }

  /** A model on the user's own server becomes the main model. */
  async useLocal(choice: LocalModelChoice): Promise<{ provider: string; model: string }> {
    this.onModelStep()
    const r = await (this.d.useLocal ?? fail('onboarding.wrongStep'))(choice)
    this.modelDone = true
    this.modelProvider = r.provider
    return r
  }

  // ---------- the first task ----------

  /** Sends the first message and waits (60 s) for the main assistant's reply; the `firstTask` step needs it. */
  async sendFirstTask(text: string): Promise<{ storedId: string }> {
    const s = this.stored()
    if (this.d.engine().mode !== 'builtin') fail('onboarding.wrongStep')
    if (this.d.prefs.get().onboarding.status === 'done' || this.stepOf(s) !== 'firstTask' || !this.d.firstTask) fail('onboarding.wrongStep')
    // M4: a late reply to the timed-out session counts; a retry waits on that session instead of sending again.
    if (this.pendingFirst && this.replied.has(this.pendingFirst)) return { storedId: this.pendingFirst }
    const r = await runFirstTask(this.d.firstTask as FirstTaskDeps, text, undefined, {
      existing: this.pendingFirst ?? undefined,
      onCreated: (id) => {
        this.pendingFirst = id
      }
    })
    this.replied.add(r.storedId)
    return r
  }

  // ---------- advance ----------

  advance(p: AdvancePayload): Promise<AdvanceResult> {
    return this.serial(() => this.advanceNow(p))
  }

  private async advanceNow(p: AdvancePayload): Promise<AdvanceResult> {
    if (!p || typeof p !== 'object' || !isStepId((p as { step?: unknown }).step)) fail('onboarding.wrongStep')
    if (this.d.prefs.get().onboarding.status === 'done') fail('onboarding.wrongStep')
    const s = this.stored()
    const skip = this.skipped()
    const current = this.stepOf(s, skip)
    // The current step, or an earlier one submitted again (Back then Next). Never a later one: that would skip a check.
    if (!STEPS.includes(p.step) || skip.includes(p.step) || STEPS.indexOf(p.step) > STEPS.indexOf(current)) fail('onboarding.wrongStep')

    const result = await this.apply(p, s)
    if (result) return result

    if (this.d.prefs.get().onboarding.status === 'pending') this.d.prefs.setOnboardingStatus('in-progress')
    const after = this.stored()
    const next = nextStep(p.step, this.skipped())
    if (next !== 'done') this.d.store.write({ ...after, step: next })
    else {
      this.d.prefs.setOnboardingStatus('done')
      this.d.store.clear()
    }
    const state = this.changed()
    // The user walked the wizard to its end: the moment the engine-home writes are accepted (C1).
    if (next === 'done') this.emit('finished')
    return { ok: true, state }
  }

  /** Applies one step; returns a result only when the walk stops here (confirmation, relaunch). */
  private async apply(p: AdvancePayload, s: StoredOnboarding): Promise<AdvanceResult | null> {
    const prefs = this.d.prefs
    switch (p.step) {
      case 'owner': {
        const owner = validOwnerName(p.ownerName)
        if (owner === null) return fail('onboarding.ownerInvalid')
        prefs.set({ ownerName: owner })
        return null
      }
      case 'mode':
        return this.applyMode(p, s)
      case 'model':
        if (!this.modelDone && !(await this.modelConfigured(p.provider))) fail('onboarding.modelMissing')
        return null
      case 'folders':
        await this.applyFolders(p.documentRoot)
        return null
      case 'assistant':
        return this.applyAssistant(p, s)
      case 'import':
      case 'phone':
        return null
      case 'team':
        await this.applyTeam(p.team, s)
        return null
      case 'firstTask':
        await this.applyFirstTask(p.storedId, s)
        return null
      default:
        return fail('onboarding.wrongStep')
    }
  }

  private async applyTeam(team: unknown, s: StoredOnboarding): Promise<void> {
    if (this.d.engine().mode !== 'builtin' || !this.d.team) fail('onboarding.wrongStep')
    if (!Array.isArray(team) || !team.every((t) => (TEAM_TEMPLATE_IDS as readonly unknown[]).includes(t))) fail('onboarding.wrongStep')
    const ids = [...new Set(team as TeamTemplateId[])]
    const already = s.teamCreated ?? []
    const todo = ids.filter((id) => !already.some((c) => c.id === id))
    const prefs = this.d.prefs
    const r = todo.length ? await createTeam(this.d.team as TeamDeps, todo, prefs.get().ownerName) : { created: [], failed: [] }
    for (const f of r.failed) console.warn('[onboarding] team member not created', f.id, f.error.slice(0, 200))
    const created = [...already, ...r.created]
    this.d.store.write({ ...s, draft: { ...s.draft, team: ids }, ...(created.length ? { teamCreated: created } : {}) })
  }

  private async applyFirstTask(storedId: unknown, s: StoredOnboarding): Promise<void> {
    if (typeof storedId !== 'string') fail('onboarding.noReply')
    if (!this.replied.has(storedId as string)) fail('onboarding.noReply')
    const first = s.teamCreated?.[0]
    if (first && this.d.firstTask) {
      try {
        const board = await this.d.firstTask.firstBoard()
        if (board) {
          const docs = this.d.prefs.get().documentRoots[0]?.path ?? null
          await this.d.firstTask.createTask(board, { title: WELCOME_TITLE, body: welcomeBody(docs), assignee: first.profile, status: 'ready' })
        }
      } catch (e) {
        // Best effort: the wizard is done either way.
        console.warn('[onboarding] welcome card not created', errText(e).slice(0, 200))
      }
    }
  }

  private async applyMode(p: Extract<AdvancePayload, { step: 'mode' }>, s: StoredOnboarding): Promise<AdvanceResult | null> {
    if (!isMemoryBackend(p.memory)) fail('onboarding.wrongStep')
    const draft: OnboardingDraft = { ...s.draft, memory: p.memory }
    const have = this.d.engineInstalled()
    // Review I5: Hindsight is saved only once its pack is installed (like engineSetMemory); until then Nisso memory.
    const deferHindsight = p.memory === 'hindsight' && !have.memory
    this.pendingHindsight = deferHindsight
    this.memoryNotice = null
    this.d.prefs.setEngineMemory(deferHindsight ? 'nisso' : p.memory)
    this.d.prefs.setEngineMode('builtin')
    if (this.d.prefs.get().onboarding.status === 'pending') this.d.prefs.setOnboardingStatus('in-progress')
    // Services are built for one engine: a dev run against the mock server starts the built-in one after a relaunch.
    if (this.d.engine().mode !== 'builtin') {
      this.d.store.write({ step: 'model', draft, chosenMode: 'builtin' })
      this.changed()
      this.d.relaunch()
      return { ok: false, relaunching: true }
    }
    this.d.store.write({ ...s, draft, chosenMode: 'builtin' })
    // M7: memory ticked after the core pack is in still fetches the memory pack (after any install in flight).
    if (deferHindsight || (!have.core && !this.installing)) this.startInstall(deferHindsight)
    else if (p.memory === 'hindsight') void Promise.resolve(this.d.hindsightReady?.()).catch(() => undefined)
    return null
  }

  /** An OAuth sign-in (or a key saved before a relaunch) left a model configured for the named provider. */
  /** A model is set on the built-in engine: the provider must match when given; without one (a re-run keeping the
   * current model) any set model counts. */
  private async modelConfigured(provider: unknown): Promise<boolean> {
    if (provider !== undefined && (typeof provider !== 'string' || !provider)) return false
    try {
      const info = await this.d.admin.modelInfo('default')
      return !!info.model && (provider === undefined || info.provider === provider)
    } catch {
      return false
    }
  }

  private async applyFolders(documentRoot: unknown): Promise<void> {
    const home = this.d.prefs.homeDir()
    if (typeof documentRoot !== 'string' || !path.isAbsolute(documentRoot)) fail('onboarding.folderInvalid')
    const doc = path.resolve(documentRoot as string)
    // M6: the same path keeps its label (a custom one such as "Client files").
    const label = this.d.prefs.get().documentRoots.find((r) => r.path === doc)?.label ?? (path.basename(doc) || doc)
    const others = this.d.prefs.get().documentRoots.filter((r) => r.path !== doc)
    // Validated (outside every engine home) before anything is created.
    const docRoots = validDocumentRoots([{ label, path: doc }, ...others].slice(0, 20), home)
    if (docRoots === null) return fail('onboarding.folderInvalid')
    try {
      await this.d.mkdir(doc)
    } catch {
      fail('onboarding.folderInvalid')
    }
    this.d.prefs.set({ documentRoots: docRoots })
  }

  private async applyAssistant(p: Extract<AdvancePayload, { step: 'assistant' }>, s: StoredOnboarding): Promise<AdvanceResult | null> {
    // I6: the SOUL write is built-in only, checked against the running engine too.
    if (this.d.engine().mode !== 'builtin') fail('onboarding.wrongStep')
    const name = typeof p.assistantName === 'string' ? p.assistantName.trim() : ''
    // An imported persona stays unless the user says so: nothing but the name is asked for then.
    const isKept = p.keepSoul === true || (p.confirm !== true && this.hasImportedPersona())
    const tone = p.tone === undefined && isKept ? s.draft.tone : (p.tone as Tone)
    const business = p.business === undefined && isKept ? s.draft.business : typeof p.business === 'string' ? p.business.trim() : null
    const isToneOk = tone === null ? isKept : TONES.includes(tone)
    if (!name || name.length > MAX_NAME || !isToneOk || business === null || business.length > MAX_BUSINESS) return fail('onboarding.assistantInvalid')
    const prefs = this.d.prefs
    const draft = { ...s.draft, assistantName: name, tone, business }
    if (!isKept) {
      // I5: a SOUL.md changed since the wizard last wrote it (the Bots page) is never overwritten unasked.
      if (p.confirm !== true && (await this.soulEditedByHand())) return { ok: false, confirmRequired: 'soulOverwrite' }
      const content = buildSoul({ name, tone: tone as Tone, business, owner: prefs.get().ownerName })
      try {
        await this.d.admin.saveSoul('default', content)
      } catch {
        fail('onboarding.assistantSaveFailed')
      }
      this.d.soulHash?.write({ sha256: sha256(content) })
    }
    // Every view shows the engine's display name of the main bot; written only when it changes.
    if ((await this.mainName()) !== name) {
      try {
        await this.d.admin.renameProfile(MAIN_BOT, name)
      } catch {
        fail('onboarding.assistantSaveFailed')
      }
    }
    this.d.store.write({ ...s, draft })
    return null
  }

  /** The main assistant's name now; null when the engine cannot tell. */
  private async mainName(): Promise<string | null> {
    try {
      const main = (await this.d.admin.profiles()).find((p) => p.isDefault || p.name === MAIN_BOT)
      return main ? botLabel(MAIN_BOT, main.displayName) : null
    } catch {
      return null
    }
  }

  /** The current SOUL.md differs from the one the wizard last wrote. Never written by the wizard: a fresh engine's
   * default, which the first run replaces. An unreadable SOUL counts as edited (keep rather than overwrite), and so does
   * whatever became of an imported persona. */
  private async soulEditedByHand(): Promise<boolean> {
    const { sha256: last, imported } = readSoulMark(this.d.soulHash)
    if (imported !== undefined) return true
    if (typeof last !== 'string') return false
    try {
      const cur = await this.d.admin.soul('default')
      return cur.exists && sha256(cur.content) !== last
    } catch {
      return true
    }
  }
}
