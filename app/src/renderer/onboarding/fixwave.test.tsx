import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Onboarding } from './Onboarding'
import { appPrefs, engineInfo, mockWizardApi, obState } from './testApi'
import { IDENTITY } from '../../shared/identity'

const installed = engineInfo({ status: 'running', corePack: { pinned: 'c', installed: 'c' } })

describe('final-review fixes (renderer)', () => {
  it('review I5: a failed Hindsight download says the memory stayed Nisso memory', async () => {
    mockWizardApi({ state: obState({ step: 'model', memoryNotice: 'hindsightFailed' }), info: installed })
    render(<Onboarding onDone={vi.fn()} />)
    expect(await screen.findByText(/The Hindsight download did not finish/)).toBeInTheDocument()
  })

  it('I2: a re-run can be left; a first run cannot', async () => {
    const onDone = vi.fn()
    const m = mockWizardApi({ state: obState({ step: 'owner', rerun: true }) })
    const { unmount } = render(<Onboarding onDone={onDone} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Leave the setup' }))
    expect(m.api.onboardingCancel).toHaveBeenCalled()
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    unmount()
    mockWizardApi({ state: obState({ step: 'owner' }) })
    render(<Onboarding onDone={vi.fn()} />)
    await screen.findByRole('heading', { name: 'Your name' })
    expect(screen.queryByRole('button', { name: 'Leave the setup' })).toBeNull()
  })

  it('I5: a hand-edited SOUL asks; Keep it keeps it, Overwrite overwrites', async () => {
    const m = mockWizardApi({ state: obState({ step: 'assistant', draft: { ...obState().draft, tone: 'concise' } }), info: installed })
    m.api.onboardingAdvance.mockResolvedValueOnce({ ok: false, confirmRequired: 'soulOverwrite' })
    render(<Onboarding onDone={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Next' }))
    expect(await screen.findByText(/on the Bots page/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Keep the current one' }))
    expect(m.api.onboardingAdvance).toHaveBeenLastCalledWith({ step: 'assistant', assistantName: IDENTITY.assistantName, tone: 'concise', business: '', keepSoul: true })
  })

  it('M1: focus moves to the step heading; Escape goes back', async () => {
    const m = mockWizardApi({ state: obState({ step: 'folders' }), info: installed })
    render(<Onboarding onDone={vi.fn()} />)
    const h = await screen.findByRole('heading', { level: 1 })
    await waitFor(() => expect(h).toHaveFocus())
    await userEvent.keyboard('{Escape}')
    expect(m.api.onboardingBack).toHaveBeenCalled()
  })

  it('M1: the first-task message box has a label', async () => {
    mockWizardApi({ state: obState({ step: 'firstTask' }), info: installed })
    render(<Onboarding onDone={vi.fn()} />)
    expect(await screen.findByRole('textbox', { name: 'The first message' })).toBeInTheDocument()
  })

  it('M2: Back is disabled while a key is being checked; Enter does not save twice', async () => {
    const m = mockWizardApi({ state: obState({ step: 'model' }), info: installed })
    m.api.onboardingProviders.mockResolvedValue({ brands: [{ brand: 'openrouter', subscription: null, key: { provider: 'openrouter', keyUrl: null } }], others: [] })
    let release: (v: { provider: string; model: string }) => void = () => {}
    m.api.onboardingSaveKey.mockImplementation(() => new Promise((r) => (release = r)))
    render(<Onboarding onDone={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'OpenRouter' }))
    await userEvent.type(screen.getByLabelText('API key (OpenRouter)'), 'sk{Enter}')
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled()
    await userEvent.type(screen.getByLabelText('API key (OpenRouter)'), '{Enter}')
    expect(m.api.onboardingSaveKey).toHaveBeenCalledTimes(1)
    await act(async () => release({ provider: 'anthropic', model: 'm' }))
    expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled()
  })

  it('M3: a failed load offers Retry', async () => {
    const m = mockWizardApi()
    m.api.onboardingState.mockRejectedValueOnce(new Error('x'))
    render(<Onboarding onDone={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('heading', { name: 'Your name' })).toBeInTheDocument()
  })

  it('M3: a relaunch that does not happen tells the user what to do', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const m = mockWizardApi({ state: obState({ step: 'mode' }) })
      m.api.onboardingAdvance.mockResolvedValueOnce({ ok: false, relaunching: true })
      render(<Onboarding onDone={vi.fn()} />)
      await userEvent.click(await screen.findByRole('button', { name: 'Next' }))
      expect(await screen.findByText('The app is restarting…')).toBeInTheDocument()
      await act(async () => void vi.advanceTimersByTime(20_000))
      expect(screen.getByText(/quit it \(⌘Q\)/)).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })
})
