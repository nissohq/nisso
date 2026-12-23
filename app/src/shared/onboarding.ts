/** First-run wizard (28) types shared by main and the renderer. */
import type { MemoryBackend } from './engine'
import { IDENTITY } from './identity'

export type StepId = 'owner' | 'mode' | 'model' | 'import' | 'folders' | 'assistant' | 'team' | 'phone' | 'firstTask'
export type OnboardingStatus = 'pending' | 'in-progress' | 'done'
export type Tone = 'concise' | 'friendly' | 'detailed'
export type TeamTemplateId = 'developer' | 'writer' | 'researcher'

export const STEP_IDS: readonly StepId[] = ['owner', 'mode', 'model', 'import', 'folders', 'assistant', 'team', 'phone', 'firstTask']
export const ONBOARDING_STATUSES: readonly OnboardingStatus[] = ['pending', 'in-progress', 'done']
export const TONES: readonly Tone[] = ['concise', 'friendly', 'detailed']
export const TEAM_TEMPLATE_IDS: readonly TeamTemplateId[] = ['developer', 'writer', 'researcher']

export const isStepId = (v: unknown): v is StepId => typeof v === 'string' && (STEP_IDS as readonly string[]).includes(v)
export const isOnboardingStatus = (v: unknown): v is OnboardingStatus => typeof v === 'string' && (ONBOARDING_STATUSES as readonly string[]).includes(v)

/** Non-secret wizard choices; persisted in onboarding.json. Never holds a key. */
export interface OnboardingDraft {
  memory: MemoryBackend
  assistantName: string
  tone: Tone | null
  business: string
  team: TeamTemplateId[]
  firstMessage: string | null
}

export interface OnboardingState {
  status: OnboardingStatus
  step: StepId
  steps: StepId[]
  draft: OnboardingDraft
  /** Team templates the wizard created (built-in); a chosen one missing here failed. */
  teamCreated: TeamTemplateId[]
  /** Started from Settings: the wizard can be left (cancel puts the status back to done). */
  rerun: boolean
  /** Review I5: the Hindsight download failed or was cancelled, so the memory stayed Nisso memory. */
  memoryNotice?: 'hindsightFailed' | null
  /** The main assistant has the persona of an import: the assistant step keeps it, unless `confirm` is sent. */
  importedPersona: boolean
}

export type AdvancePayload =
  | { step: 'owner'; ownerName: string }
  /** The engine step: the app's own engine is set up, with this memory. */
  | { step: 'mode'; memory: MemoryBackend }
  /** After saveKey/OAuth. */
  | { step: 'model'; provider?: string; model?: string }
  /** Moves on. What the user chose to bring over goes through `importStart`. */
  | { step: 'import' }
  | { step: 'folders'; documentRoot: string }
  /** `confirm` overwrites a SOUL.md edited since the wizard wrote it; `keepSoul` keeps it (spec: never overwrite unasked).
   * Where it is kept, also an imported one, `tone` and `business` say nothing and can be left out. */
  | { step: 'assistant'; assistantName: string; tone?: Tone; business?: string; confirm?: boolean; keepSoul?: boolean }
  | { step: 'team'; team: TeamTemplateId[] }
  | { step: 'phone' }
  /** The session the first reply arrived in. */
  | { step: 'firstTask'; storedId: string }

export type AdvanceResult = { ok: true; state: OnboardingState } | { ok: false; confirmRequired: 'soulOverwrite' } | { ok: false; relaunching: true }

/** Product decision (2026-12-10): the main assistant's name defaults to the identity's `assistantName` ("Nisso"). */
export const DEFAULT_DRAFT: OnboardingDraft = Object.freeze({ memory: 'nisso', assistantName: IDENTITY.assistantName, tone: null, business: '', team: [], firstMessage: null }) as OnboardingDraft

/** One provider choice on the model step: an API key form, or the engine's own OAuth sign-in. */
export interface ProviderCard {
  slug: string
  name: string
  auth: 'key' | 'oauth'
  recommended: boolean
  /** Where the user gets a key (key cards of known providers only). */
  keyUrl: string | null
}

/** The brand cards of the model step. */
export type BrandId = 'claude' | 'openai' | 'openrouter' | 'gemini' | 'deepseek' | 'kimi'

/** One brand card: its subscription sign-in and its key sign-in, each only when the engine offers it. */
export interface BrandCard {
  brand: BrandId
  /** `claude-cli`: the engine's own `claude` login; `device`: the engine's device-code sign-in (ChatGPT). */
  subscription: { provider: string; flow: 'claude-cli' | 'device' } | null
  key: { provider: string; keyUrl: string | null } | null
}

/** What the model step offers: the brand cards, then every other provider. */
export interface ProviderChoices {
  brands: BrandCard[]
  others: ProviderCard[]
}

/** The engine refuses a model with a smaller window. */
export const MIN_CONTEXT = 64_000

/** A model server the user runs: Ollama, LM Studio, or anything else that speaks OpenAI's API. */
export interface LocalServer {
  kind: 'ollama' | 'lmstudio' | 'other'
  /** Without a path ("http://127.0.0.1:11434"); `other` keeps its own ("http://10.0.0.5:8000/v1"). */
  baseUrl: string
  models: LocalModel[]
  /** It answers, but only with a key: its models are not known. */
  locked?: true
}

export interface LocalModel {
  id: string
  /** The most tokens it can take; null: the server does not say. */
  context: number | null
  /** Why a bot cannot use it; null: it can. */
  problem: 'context' | 'tools' | null
}

/** The chosen local model. `key` is for a server that asks for one ('' for none); it only passes through. */
export interface LocalModelChoice {
  baseUrl: string
  key: string
  model: string
}

/** The engine's names for servers on this machine: a VPS that shares the bot cannot reach them. */
export const isMacOnlyProvider = (id: string | null | undefined): boolean => !!id && /^(ollama$|lmstudio$|mac-server(-|$))/.test(id)
/** What the app asks a local server for: a little above the engine's floor (MIN_CONTEXT). */
export const WANTED_CONTEXT = 65_536

export interface DeviceCodeStart {
  sessionId: string
  userCode: string
  verificationUrl: string
  expiresIn: number
}

export type DeviceCodeStatus = 'pending' | 'approved' | 'expired' | 'error' | 'cancelled'

/** The built-in engine's own Claude login (the `claude` CLI under the engine's CLAUDE_CONFIG_DIR). */
export interface ClaudeStatus {
  installed: boolean
  /** Older than the Claude subscription plugin accepts (2.1.280). */
  outdated: boolean
  /** A subscription login (an API-key login does not count). */
  loggedIn: boolean
  /** e.g. "Claude Max"; '' when not logged in. */
  plan: string
  version: string | null
}

/** The prefilled, editable first message (UI copy). */
export const FIRST_MESSAGE_KEY = 'onboarding.firstTask.defaultMessage'
