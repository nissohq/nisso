import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createI18n } from '../../shared/i18n'
import { I18nProvider } from '../i18n/I18nProvider'
import { Onboarding } from './Onboarding'
import { appPrefs, engineInfo, mockWizardApi, obState } from './testApi'
import { DEFAULT_DRAFT } from '../../shared/onboarding'

afterAll(() => {
  createI18n('en')
})

describe('Onboarding', () => {
  it('starts with the name: no language step, no Back', async () => {
    mockWizardApi()
    render(<Onboarding onDone={vi.fn()} />)
    expect(await screen.findByRole('heading', { name: 'Your name' })).toBeInTheDocument()
    expect(screen.getByText('1 / 8')).toBeInTheDocument()
    expect(screen.queryByText('Language')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull()
  })

  it('owner step is prefilled and refuses empty', async () => {
    const m = mockWizardApi({ state: obState({ step: 'owner' }), prefs: appPrefs({ ownerName: 'Anna' }) })
    render(<Onboarding onDone={vi.fn()} />)
    expect(await screen.findByText('What should your bots call you?')).toBeInTheDocument()
    const input = await screen.findByDisplayValue('Anna')
    await userEvent.clear(input)
    await userEvent.type(input, '   ')
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    await userEvent.clear(input)
    await userEvent.type(input, 'Penny')
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'owner', ownerName: 'Penny' })
  })

  it('Back calls onboardingBack', async () => {
    const m = mockWizardApi({ state: obState({ step: 'folders' }) })
    render(<Onboarding onDone={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Back' }))
    expect(m.api.onboardingBack).toHaveBeenCalledTimes(1)
  })

  it('a pushed state moves the wizard; done calls onDone', async () => {
    const m = mockWizardApi()
    const onDone = vi.fn()
    render(<Onboarding onDone={onDone} />)
    await screen.findByRole('heading', { name: 'Your name' })
    act(() => m.pushState(obState({ step: 'firstTask' })))
    expect(await screen.findByRole('heading', { name: 'Your first task' })).toBeInTheDocument()
    act(() => m.pushState(obState({ step: 'firstTask', status: 'done' })))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
  })

  it('an advance error is shown translated', async () => {
    const m = mockWizardApi({ state: obState({ step: 'owner' }) })
    m.api.onboardingAdvance.mockRejectedValueOnce(new Error('⟦onboarding.ownerInvalid⟧{}'))
    render(<Onboarding onDone={vi.fn()} />)
    await screen.findByDisplayValue('Anna')
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('Enter a name of 1–60 characters.')).toBeInTheDocument()
  })

  it('builtin with missing pack shows the engine footer with progress', async () => {
    const m = mockWizardApi({ state: obState({ step: 'owner' }) })
    render(<Onboarding onDone={vi.fn()} />)
    await screen.findByDisplayValue('Anna')
    act(() => m.pushProgress({ kind: 'core', phase: 'download', received: 50_000_000, total: 100_000_000 }))
    const footer = await screen.findByRole('status', { name: 'Engine' })
    expect(footer).toHaveTextContent('Downloading the engine')
    expect(footer).toHaveTextContent('50%')
    expect(footer).toHaveTextContent('50 MB')
  })

  it('no engine footer once the core pack is installed', async () => {
    mockWizardApi({ state: obState({ step: 'owner' }), info: engineInfo({ corePack: { pinned: 'c', installed: 'c' } }) })
    render(<Onboarding onDone={vi.fn()} />)
    await screen.findByDisplayValue('Anna')
    expect(screen.queryByRole('status', { name: 'Engine' })).toBeNull()
  })

  it('download error shows retry', async () => {
    const m = mockWizardApi({ state: obState({ step: 'owner', draft: { ...DEFAULT_DRAFT, memory: 'hindsight', team: [] } }), info: engineInfo({ install: { running: false, error: 'engine.downloadFailed' } }) })
    render(<Onboarding onDone={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(m.api.engineInstall).toHaveBeenCalledWith(['core', 'memory'])
  })

  it('wizard renders in English', async () => {
    mockWizardApi({ state: obState({ step: 'owner' }), prefs: appPrefs({ languageResolved: 'en' }) })
    render(
      <I18nProvider lang="en">
        <Onboarding onDone={vi.fn()} />
      </I18nProvider>
    )
    expect(await screen.findByText('What should your bots call you?')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next' })).toBeInTheDocument()
  })
})
