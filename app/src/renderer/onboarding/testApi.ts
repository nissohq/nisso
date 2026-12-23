// Test-only: a mocked window.nisso for the wizard tests (named so the i18n literal guard treats it as test support).
import { vi } from 'vitest'
import type { AppPrefs } from '../../shared/admin'
import type { EngineInfo, Progress } from '../../shared/engine'
import type { NissoApi } from '../../shared/ipc'
import { DEFAULT_DRAFT, type AdvancePayload, type AdvanceResult, type OnboardingState, type ClaudeStatus, type DeviceCodeStatus, type LocalModelChoice, type LocalServer, type ProviderChoices, type StepId } from '../../shared/onboarding'

const STEPS: StepId[] = ['owner', 'mode', 'model', 'folders', 'assistant', 'team', 'phone', 'firstTask']

export function obState(over: Partial<OnboardingState> = {}): OnboardingState {
  return {
    status: 'in-progress',
    step: 'owner',
    steps: STEPS,
    draft: { ...DEFAULT_DRAFT, team: [] },
    teamCreated: [],
    rerun: false,
    importedPersona: false,
    ...over
  }
}

export function appPrefs(over: Partial<AppPrefs> = {}): AppPrefs {
  return {
    launchAtLogin: false,
    launchAtLoginAvailable: false,
    notificationsEnabled: true,
    briefTime: '08:00',
    theme: 'system', edgeGlass: 0,
    edgeTab: true,
    hiddenBots: [], primaryBot: 'default',
    language: 'auto',
    languageResolved: 'en',
    ownerName: 'Anna',
    documentRoots: [{ label: 'Nisso', path: '/Users/u/Documents/Nisso' }],
    engineMode: null,
    onboardingStatus: 'pending',
    ...over
  }
}

export function engineInfo(over: Partial<EngineInfo> = {}): EngineInfo {
  return {
    mode: 'builtin',
    status: 'missing',
    detail: null,
    detailParams: {},
    version: null,
    memoryBackend: 'hindsight',
    corePack: { pinned: 'core-1', installed: null },
    memoryPack: { pinned: 'mem-1', installed: null, size: null },
    memoryLocalPack: { pinned: null, installed: null },
    embedder: null, hindsightData: false, localEmbedderOffered: false,
    install: { running: true, error: null },
    ...over
  } as EngineInfo
}

/** window.nisso with the wizard's methods; `push*` fire the subscriptions. */
export function mockWizardApi(o: { state?: OnboardingState; prefs?: AppPrefs; info?: EngineInfo; extra?: Record<string, unknown> } = {}) {
  let state = o.state ?? obState()
  const subs = { state: [] as ((s: OnboardingState) => void)[], progress: [] as ((p: Progress) => void)[], info: [] as ((i: EngineInfo) => void)[] }
  const api = {
    onboardingState: vi.fn(async () => state),
    onOnboardingState: vi.fn((cb: (s: OnboardingState) => void) => {
      subs.state.push(cb)
      return () => void (subs.state = subs.state.filter((x) => x !== cb))
    }),
    onboardingAdvance: vi.fn(async (_p: AdvancePayload): Promise<AdvanceResult> => ({ ok: true as const, state })),
    onboardingBack: vi.fn(async () => state),
    onboardingProviders: vi.fn(async (): Promise<ProviderChoices> => ({ brands: [], others: [] })),
    onboardingSaveKey: vi.fn(async () => ({ provider: 'anthropic', model: 'claude-sonnet-5-5' })),
    onboardingUseLocal: vi.fn(async (_c: LocalModelChoice) => ({ provider: 'ollama', model: 'llama3.2:1b-nisso-64k' })),
    localServers: vi.fn(async (): Promise<LocalServer[]> => []),
    localProbe: vi.fn(async (): Promise<LocalServer> => ({ kind: 'other', baseUrl: 'http://10.0.0.5:8000/v1', models: [{ id: 'm', context: null, problem: null }] })),
    onboardingClaudeStatus: vi.fn(async (): Promise<ClaudeStatus> => ({ installed: true, outdated: false, loggedIn: false, plan: '', version: '2.1.346' })),
    onboardingClaudeLogin: vi.fn(async () => ({ installed: true, outdated: false, loggedIn: true, plan: 'Claude Max', version: '2.1.346' })),
    onboardingClaudeLoginCancel: vi.fn(async () => undefined),
    onboardingClaudeLoginUrl: vi.fn(async (): Promise<string | null> => null),
    onboardingClaudeLoginCode: vi.fn(async () => true),
    onboardingDeviceStart: vi.fn(async () => ({ sessionId: 's1', userCode: 'ABCD-1234', verificationUrl: 'https://auth.openai.com/codex/device', expiresIn: 900 })),
    onboardingDevicePoll: vi.fn(async (_p: string, _s: string): Promise<DeviceCodeStatus> => 'approved'),
    onboardingDeviceCancel: vi.fn(async () => undefined),
    onboardingUseSubscription: vi.fn(async (provider: string) => ({ provider, model: provider === 'openai-codex' ? 'gpt-5.5' : 'claude-sonnet-5-5' })),
    onboardingFirstTask: vi.fn(async () => ({ storedId: 's1' })),
    onboardingRestart: vi.fn(async () => state),
    onboardingCancel: vi.fn(async () => ({ ...state, status: 'done' as const })),
    getAppPrefs: vi.fn(async () => o.prefs ?? appPrefs()),
    engineInfo: vi.fn(async () => o.info ?? engineInfo()),
    onEngineInfo: vi.fn((cb: (i: EngineInfo) => void) => {
      subs.info.push(cb)
      return () => void (subs.info = subs.info.filter((x) => x !== cb))
    }),
    onEngineProgress: vi.fn((cb: (p: Progress) => void) => {
      subs.progress.push(cb)
      return () => void (subs.progress = subs.progress.filter((x) => x !== cb))
    }),
    engineInstall: vi.fn(async () => undefined),
    engineOpenLogs: vi.fn(async () => undefined),
    onLanguage: vi.fn(() => () => undefined),
  }
  Object.assign(api, o.extra ?? {})
  window.nisso = api as unknown as NissoApi
  return {
    api,
    setState: (s: OnboardingState) => {
      state = s
    },
    pushState: (s: OnboardingState) => {
      state = s
      for (const cb of subs.state) cb(s)
    },
    pushProgress: (p: Progress) => subs.progress.forEach((cb) => cb(p)),
    pushInfo: (i: EngineInfo) => subs.info.forEach((cb) => cb(i))
  }
}
