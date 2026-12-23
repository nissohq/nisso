import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { DeviceCodeStatus, ProviderChoices } from '../../shared/onboarding'
import { Onboarding } from './Onboarding'
import { appPrefs, engineInfo, mockWizardApi, obState } from './testApi'

describe('mode step', () => {
  it('builtin info and the three memory options, Nisso memory by default; picking Hindsight sends hindsight', async () => {
    const m = mockWizardApi({ state: obState({ step: 'mode' }), info: engineInfo({ corePack: { pinned: 'core-1', installed: null, size: 187_300_000 }, memoryPack: { pinned: 'mem-1', installed: null, size: 210_400_000 }, install: { running: false, error: null } }) })
    render(<Onboarding onDone={vi.fn()} />)
    // The size comes from the lock (corePack.size), not the copy.
    expect(await screen.findByText('The app downloads its own engine (about 187 MB).')).toBeInTheDocument()
    // One engine: nothing to choose but its memory.
    expect(screen.getAllByRole('radiogroup')).toHaveLength(1)
    expect(screen.getByRole('radio', { name: /memory \(recommended, light\)/ })).toBeChecked()
    expect(screen.getByText('Your bots remember, with no extra download.')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /No memory/ })).not.toBeChecked()
    const hs = await screen.findByRole('radio', { name: /Hindsight \(Pro: for stronger machines, ~210 MB download\)/ })
    expect(hs).not.toBeChecked()
    await userEvent.click(hs)
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'mode', memory: 'hindsight' })
  })

  it('none sends none; without a lock size the Hindsight label has no number', async () => {
    const m = mockWizardApi({ state: obState({ step: 'mode' }) })
    render(<Onboarding onDone={vi.fn()} />)
    expect(await screen.findByRole('radio', { name: /^Hindsight \(Pro: for stronger machines\)/ })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('radio', { name: /No memory/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'mode', memory: 'none' })
  })

  it('a running Hindsight download shows progress and Cancel; a failed one offers Retry', async () => {
    const m = mockWizardApi({
      state: obState({ step: 'mode', draft: { ...obState().draft, memory: 'hindsight' } }),
      extra: { engineInstallCancel: vi.fn(async () => undefined) },
      info: engineInfo({ corePack: { pinned: 'core-1', installed: 'core-1' }, install: { running: true, error: null } })
    })
    render(<Onboarding onDone={vi.fn()} />)
    await screen.findByRole('radio', { name: /^Hindsight/ })
    await act(async () => undefined)
    act(() => m.pushProgress({ kind: 'memory', phase: 'download', received: 50, total: 100 }))
    expect(await screen.findByText('Downloading Hindsight: 50%')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect((m.api as unknown as { engineInstallCancel: ReturnType<typeof vi.fn> }).engineInstallCancel).toHaveBeenCalled()
    act(() => m.pushInfo(engineInfo({ corePack: { pinned: 'core-1', installed: 'core-1' }, install: { running: false, error: null } })))
    expect(await screen.findByText('You stopped the download.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(m.api.engineInstall).toHaveBeenCalledWith(['core', 'memory'])
    act(() => m.pushInfo(engineInfo({ corePack: { pinned: 'core-1', installed: 'core-1' }, install: { running: false, error: 'engine.downloadFailed' } })))
    expect(await screen.findAllByRole('button', { name: 'Retry' })).not.toHaveLength(0)
  })

})

describe('model step', () => {
  const PROVIDERS: ProviderChoices = {
    brands: [
      { brand: 'claude', subscription: { provider: 'claude-subscription-directsdk-experimental', flow: 'claude-cli' }, key: { provider: 'anthropic', keyUrl: 'https://console.anthropic.com/settings/keys' } },
      { brand: 'openai', subscription: { provider: 'openai-codex', flow: 'device' }, key: { provider: 'openai-api', keyUrl: 'https://platform.openai.com/api-keys' } },
      { brand: 'openrouter', subscription: null, key: { provider: 'openrouter', keyUrl: 'https://openrouter.ai/keys' } }
    ],
    others: [{ slug: 'nous', name: 'Nous Portal', auth: 'oauth' as const, recommended: false, keyUrl: null }]
  }

  it('builtin model step waits for the engine, then saves the key and clears the input', async () => {
    const openExternal = vi.fn(async () => undefined)
    const m = mockWizardApi({ state: obState({ step: 'model' }), info: engineInfo({ status: 'starting', corePack: { pinned: 'c', installed: 'c' } }), extra: { openExternal } })
    m.api.onboardingProviders.mockResolvedValue(PROVIDERS)
    render(<Onboarding onDone={vi.fn()} />)
    expect(await screen.findByText(/Waiting for the engine to start/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    act(() => m.pushInfo(engineInfo({ status: 'running', corePack: { pinned: 'c', installed: 'c' } })))
    await userEvent.click(await screen.findByRole('button', { name: 'Claude' }))
    expect(screen.getByRole('button', { name: /Nous Portal/ })).toBeDisabled()
    expect(screen.getByText('More providers')).toBeInTheDocument()
    // The subscription is the default method; the key is one click away.
    expect(screen.getByRole('radio', { name: 'With a Claude subscription (Pro/Max)' })).toBeChecked()
    await userEvent.click(screen.getByRole('radio', { name: 'With an API key' }))
    await userEvent.click(screen.getByRole('button', { name: 'Where do I get a key?' }))
    expect(openExternal).toHaveBeenCalledWith('https://console.anthropic.com/settings/keys')
    const input = screen.getByLabelText('API key (Claude)')
    expect(input).toHaveAttribute('type', 'password')
    await userEvent.type(input, 'sk-ant-x')
    await userEvent.click(screen.getByRole('button', { name: 'Check and save' }))
    expect(m.api.onboardingSaveKey).toHaveBeenCalledWith('anthropic', 'sk-ant-x')
    expect(await screen.findByText('claude-sonnet-5-5 is set')).toBeInTheDocument()
    expect(screen.getByLabelText('API key (Claude)')).toHaveValue('')
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'model', provider: 'anthropic', model: 'claude-sonnet-5-5' })
  })

  it('a push that arrives before the first answer is kept', async () => {
    const m = mockWizardApi({ state: obState({ step: 'model' }), info: engineInfo({ status: 'starting', corePack: { pinned: 'c', installed: 'c' } }) })
    m.api.onboardingProviders.mockResolvedValue(PROVIDERS)
    let answer: (i: ReturnType<typeof engineInfo>) => void = () => undefined
    m.api.engineInfo.mockImplementation(() => new Promise((r) => (answer = r)))
    render(<Onboarding onDone={vi.fn()} />)
    await screen.findByText(/Waiting for the engine to start/)
    act(() => m.pushInfo(engineInfo({ status: 'running', corePack: { pinned: 'c', installed: 'c' } })))
    await act(async () => answer(engineInfo({ status: 'starting', corePack: { pinned: 'c', installed: 'c' } })))
    expect(await screen.findByRole('button', { name: 'Claude' })).toBeInTheDocument()
  })

  // Owner's first run (2026-12-11): a core pack without gatewayFleetIsolated runs serve with the gateway held back, so
  // the engine reports degraded/engine.gatewayUnverified for good; the step must not wait on that.
  it('a running engine with the gateway held back (degraded, gatewayUnverified) shows the providers, not the wait', async () => {
    const m = mockWizardApi({
      state: obState({ step: 'model' }),
      info: engineInfo({ status: 'degraded', detail: 'engine.gatewayUnverified', corePack: { pinned: 'c', installed: 'c' }, install: { running: false, error: null } })
    })
    m.api.onboardingProviders.mockResolvedValue(PROVIDERS)
    render(<Onboarding onDone={vi.fn()} />)
    expect(await screen.findByRole('button', { name: 'Claude' })).toBeInTheDocument()
    expect(screen.queryByText(/Waiting for the engine to start/)).toBeNull()
  })

  it('a really degraded engine (a child down) still waits', async () => {
    mockWizardApi({
      state: obState({ step: 'model' }),
      info: engineInfo({ status: 'degraded', detail: 'engine.childDegraded', corePack: { pinned: 'c', installed: 'c' }, install: { running: false, error: null } })
    })
    render(<Onboarding onDone={vi.fn()} />)
    expect(await screen.findByText(/Waiting for the engine to start/)).toBeInTheDocument()
  })

  it('waiting with the core already installed does not point at a download below', async () => {
    const m = mockWizardApi({ state: obState({ step: 'model' }), info: engineInfo({ status: 'starting', corePack: { pinned: 'c', installed: 'c' }, install: { running: false, error: null } }) })
    render(<Onboarding onDone={vi.fn()} />)
    await waitFor(() => expect(m.api.engineInfo).toHaveBeenCalled())
    await act(async () => {})
    expect(screen.getByText('Waiting for the engine to start.')).toBeInTheDocument()
    expect(screen.queryByText(/download/i)).toBeNull()
  })

  it('a lost engineInfo push: the step asks again while it waits', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const m = mockWizardApi({ state: obState({ step: 'model' }), info: engineInfo({ status: 'starting', corePack: { pinned: 'c', installed: 'c' } }) })
      m.api.onboardingProviders.mockResolvedValue(PROVIDERS)
      render(<Onboarding onDone={vi.fn()} />)
      expect(await screen.findByText(/Waiting for the engine to start/)).toBeInTheDocument()
      // The engine comes up, but no push reaches the window.
      m.api.engineInfo.mockResolvedValue(engineInfo({ status: 'running', corePack: { pinned: 'c', installed: 'c' } }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000)
      })
      expect(await screen.findByRole('button', { name: 'Claude' })).toBeInTheDocument()
      // Once running it stops asking.
      const calls = m.api.engineInfo.mock.calls.length
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000)
      })
      expect(m.api.engineInfo.mock.calls.length).toBe(calls)
    } finally {
      vi.useRealTimers()
    }
  })

  it('key error is shown translated', async () => {
    const m = mockWizardApi({ state: obState({ step: 'model' }), info: engineInfo({ status: 'running', corePack: { pinned: 'c', installed: 'c' } }) })
    m.api.onboardingProviders.mockResolvedValue(PROVIDERS)
    m.api.onboardingSaveKey.mockRejectedValueOnce(new Error("Error invoking remote method 'nisso:onboardingSaveKey': Error: ⟦onboarding.keyInvalid⟧{}"))
    render(<Onboarding onDone={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Claude' }))
    await userEvent.click(screen.getByRole('radio', { name: 'With an API key' }))
    await userEvent.type(screen.getByLabelText('API key (Claude)'), 'bad')
    await userEvent.click(screen.getByRole('button', { name: 'Check and save' }))
    expect(await screen.findByText('The key is invalid.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
  })
})

describe('folders step', () => {
  it('folders: the default document folder', async () => {
    const pickFolder = vi.fn(async () => '/Volumes/work/Docs')
    const m = mockWizardApi({ state: obState({ step: 'folders' }), prefs: appPrefs(), extra: { pickFolder } })
    render(<Onboarding onDone={vi.fn()} />)
    expect(await screen.findByText('/Users/u/Documents/Nisso')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'folders', documentRoot: '/Users/u/Documents/Nisso' })
  })

  it('folders: another document folder', async () => {
    const pickFolder = vi.fn<() => Promise<string | null>>().mockResolvedValueOnce('/Volumes/work/Docs')
    const m = mockWizardApi({ state: obState({ step: 'folders' }), prefs: appPrefs(), extra: { pickFolder } })
    render(<Onboarding onDone={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Another folder…' }))
    expect(await screen.findByText('/Volumes/work/Docs')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'folders', documentRoot: '/Volumes/work/Docs' })
  })
})

describe('model step on a re-run', () => {
  it('an already set model can be kept without a new key', async () => {
    const adminModelInfo = vi.fn(async () => ({ model: 'gpt-6', provider: 'openai', effectiveContextLength: 0, capabilities: {}, effort: '' }))
    const m = mockWizardApi({ state: obState({ step: 'model' }), info: engineInfo({ status: 'running', corePack: { pinned: 'c', installed: 'c' } }), extra: { adminModelInfo } })
    render(<Onboarding onDone={vi.fn()} />)
    expect(await screen.findByText('It uses openai/gpt-6 now. Keep it, or enter a new key.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'model' })
    expect(m.api.onboardingSaveKey).not.toHaveBeenCalled()
  })
})

describe('model step: subscriptions', () => {
  const RUNNING = engineInfo({ status: 'running', corePack: { pinned: 'c', installed: 'c' } })
  const CHOICES: ProviderChoices = {
    brands: [
      { brand: 'claude', subscription: { provider: 'claude-subscription-directsdk-experimental', flow: 'claude-cli' }, key: { provider: 'anthropic', keyUrl: null } },
      { brand: 'openai', subscription: { provider: 'openai-codex', flow: 'device' }, key: { provider: 'openai-api', keyUrl: null } },
      { brand: 'openrouter', subscription: null, key: { provider: 'openrouter', keyUrl: null } }
    ],
    others: []
  }

  it('the three cards show the full logos (svg) and name the brand', async () => {
    const m = mockWizardApi({ state: obState({ step: 'model' }), info: RUNNING })
    m.api.onboardingProviders.mockResolvedValue(CHOICES)
    render(<Onboarding onDone={vi.fn()} />)
    for (const name of ['Claude', 'OpenAI', 'OpenRouter']) {
      const b = await screen.findByRole('button', { name })
      expect(b.querySelector('svg')).not.toBeNull()
    }
  })

  it('Claude: sign in in the browser, then it becomes the model by itself', async () => {
    const m = mockWizardApi({ state: obState({ step: 'model' }), info: RUNNING })
    m.api.onboardingProviders.mockResolvedValue(CHOICES)
    render(<Onboarding onDone={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Claude' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in to Claude' }))
    expect(m.api.onboardingClaudeLogin).toHaveBeenCalled()
    expect(await screen.findByText('claude-sonnet-5-5 is set')).toBeInTheDocument()
    expect(m.api.onboardingUseSubscription).toHaveBeenCalledWith('claude-subscription-directsdk-experimental')
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'model', provider: 'claude-subscription-directsdk-experimental', model: 'claude-sonnet-5-5' })
  })

  it('Claude: the code the browser shows is pasted in the app; a wrong one ends with Start again', async () => {
    const m = mockWizardApi({ state: obState({ step: 'model' }), info: RUNNING })
    m.api.onboardingProviders.mockResolvedValue(CHOICES)
    let finish: (s: { installed: boolean; outdated: boolean; loggedIn: boolean; plan: string; version: string }) => void = () => {}
    m.api.onboardingClaudeLogin.mockImplementationOnce(() => new Promise((r) => (finish = r)))
    render(<Onboarding onDone={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Claude' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in to Claude' }))
    await userEvent.type(screen.getByLabelText('If the browser shows a code, paste it here:'), 'abc123def456#st{Enter}')
    expect(m.api.onboardingClaudeLoginCode).toHaveBeenCalledWith('abc123def456#st')
    expect(await screen.findByText('Checking the code…')).toBeInTheDocument()
    await act(async () => finish({ installed: true, outdated: false, loggedIn: false, plan: '', version: '2.1.346' }))
    expect(await screen.findByText(/The sign-in did not work/)).toBeInTheDocument()
    expect(m.api.onboardingUseSubscription).not.toHaveBeenCalled()
  })

  it('Claude Code missing: the install line and Check again', async () => {
    const m = mockWizardApi({ state: obState({ step: 'model' }), info: RUNNING })
    m.api.onboardingProviders.mockResolvedValue(CHOICES)
    m.api.onboardingClaudeStatus.mockResolvedValueOnce({ installed: false, outdated: false, loggedIn: false, plan: '', version: null })
    render(<Onboarding onDone={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Claude' }))
    expect(await screen.findByText('curl -fsSL https://claude.ai/install.sh | bash')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(await screen.findByRole('button', { name: 'Sign in to Claude' })).toBeInTheDocument()
  })

  it('already signed in: Use this one sets it', async () => {
    const m = mockWizardApi({ state: obState({ step: 'model' }), info: RUNNING })
    m.api.onboardingProviders.mockResolvedValue(CHOICES)
    m.api.onboardingClaudeStatus.mockResolvedValue({ installed: true, outdated: false, loggedIn: true, plan: 'Claude Max', version: '2.1.346' })
    render(<Onboarding onDone={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Claude' }))
    expect(await screen.findByText('Signed in: Claude Max')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Use this' }))
    expect(await screen.findByText('claude-sonnet-5-5 is set')).toBeInTheDocument()
  })

  it('ChatGPT: the code and the page, then the model once approved', async () => {
    const openExternal = vi.fn(async () => undefined)
    let approve: (s: DeviceCodeStatus) => void = () => {}
    const m = mockWizardApi({ state: obState({ step: 'model' }), info: RUNNING, extra: { openExternal } })
    m.api.onboardingProviders.mockResolvedValue(CHOICES)
    m.api.onboardingDevicePoll.mockImplementationOnce(() => new Promise((r) => (approve = r)))
    render(<Onboarding onDone={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'OpenAI' }))
    await userEvent.click(screen.getByRole('button', { name: 'Sign in with ChatGPT' }))
    expect(await screen.findByText('ABCD-1234')).toBeInTheDocument()
    expect(openExternal).toHaveBeenCalledWith('https://auth.openai.com/codex/device')
    await act(async () => approve('approved'))
    expect(await screen.findByText('gpt-5.5 is set')).toBeInTheDocument()
    expect(m.api.onboardingUseSubscription).toHaveBeenCalledWith('openai-codex')
  })

  it('ChatGPT: an expired code offers a new one', async () => {
    const m = mockWizardApi({ state: obState({ step: 'model' }), info: RUNNING })
    m.api.onboardingProviders.mockResolvedValue(CHOICES)
    m.api.onboardingDevicePoll.mockResolvedValueOnce('expired')
    render(<Onboarding onDone={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'OpenAI' }))
    await userEvent.click(screen.getByRole('button', { name: 'Sign in with ChatGPT' }))
    expect(await screen.findByText('The code expired.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Get a new code' })).toBeEnabled()
  })

  it('OpenAI key goes to the engine slug openai-api', async () => {
    const m = mockWizardApi({ state: obState({ step: 'model' }), info: RUNNING })
    m.api.onboardingProviders.mockResolvedValue(CHOICES)
    render(<Onboarding onDone={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'OpenAI' }))
    await userEvent.click(screen.getByRole('radio', { name: 'With an API key' }))
    await userEvent.type(screen.getByLabelText('API key (OpenAI)'), 'sk-x')
    await userEvent.click(screen.getByRole('button', { name: 'Check and save' }))
    expect(m.api.onboardingSaveKey).toHaveBeenCalledWith('openai-api', 'sk-x')
  })
})

describe('model step: Gemini, DeepSeek, Kimi and local models', () => {
  const RUNNING = engineInfo({ status: 'running', corePack: { pinned: 'c', installed: 'c' } })
  const OLLAMA = {
    kind: 'ollama' as const,
    baseUrl: 'http://127.0.0.1:11434',
    models: [
      { id: 'small:1b', context: 40960, problem: 'context' as const },
      { id: 'plain:1b', context: 131072, problem: 'tools' as const },
      { id: 'llama3.2:1b', context: 131072, problem: null }
    ]
  }

  it('a new brand takes a key', async () => {
    const m = mockWizardApi({ state: obState({ step: 'model' }), info: RUNNING })
    m.api.onboardingProviders.mockResolvedValue({ brands: [{ brand: 'deepseek', subscription: null, key: { provider: 'deepseek', keyUrl: null } }], others: [] })
    render(<Onboarding onDone={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'DeepSeek' }))
    await userEvent.type(screen.getByLabelText('API key (DeepSeek)'), 'sk-d')
    await userEvent.click(screen.getByRole('button', { name: 'Check and save' }))
    expect(m.api.onboardingSaveKey).toHaveBeenCalledWith('deepseek', 'sk-d')
  })

  it('a local model: the usable one is picked, the others say why not', async () => {
    const m = mockWizardApi({ state: obState({ step: 'model' }), info: RUNNING })
    m.api.localServers.mockResolvedValue([OLLAMA])
    render(<Onboarding onDone={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Local model' }))
    expect(await screen.findByRole('radio', { name: /llama3\.2:1b/ })).toBeChecked()
    expect(screen.getByRole('radio', { name: /small:1b.*context too small for a bot/ })).toBeDisabled()
    expect(screen.getByRole('radio', { name: /plain:1b.*can't use tools/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'Use this' }))
    expect(m.api.onboardingUseLocal).toHaveBeenCalledWith({ baseUrl: 'http://127.0.0.1:11434', key: '', model: 'llama3.2:1b' })
    expect(await screen.findByText('llama3.2:1b-nisso-64k is set')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'model', provider: 'ollama', model: 'llama3.2:1b-nisso-64k' })
  })

  it('nothing running, then a server without chat models, then a typed address with a key', async () => {
    const m = mockWizardApi({ state: obState({ step: 'model' }), info: RUNNING })
    render(<Onboarding onDone={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Local model' }))
    expect(await screen.findByText(/Neither Ollama nor LM Studio is running/)).toBeInTheDocument()
    m.api.localServers.mockResolvedValue([{ ...OLLAMA, models: [] }])
    await userEvent.click(screen.getByRole('button', { name: 'Search again' }))
    expect(await screen.findByText(/There is no chat model on it yet/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Use this' })).toBeNull()
    await userEvent.click(screen.getByText('Another address'))
    await userEvent.type(screen.getByLabelText("The server's address"), '10.0.0.5:8000')
    await userEvent.type(screen.getByLabelText(/^Key/), 'k')
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(m.api.localProbe).toHaveBeenCalledWith('10.0.0.5:8000', 'k')
    expect(await screen.findByRole('radio', { name: 'm' })).toBeChecked()
    await userEvent.click(screen.getByRole('button', { name: 'Use this' }))
    expect(m.api.onboardingUseLocal).toHaveBeenCalledWith({ baseUrl: 'http://10.0.0.5:8000/v1', key: 'k', model: 'm' })
  })
})
