import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createI18n } from '../../shared/i18n'
import { I18nProvider } from '../i18n/I18nProvider'
import { Onboarding } from './Onboarding'
import { engineInfo, mockWizardApi, obState } from './testApi'
import { IDENTITY } from '../../shared/identity'

afterAll(() => {
  createI18n('hu')
})
afterEach(() => sessionStorage.clear())

const installed = engineInfo({ status: 'running', corePack: { pinned: 'c', installed: 'c' } })

describe('assistant step', () => {
  it('assistant builtin needs name and tone; sends business', async () => {
    const m = mockWizardApi({ state: obState({ step: 'assistant' }), info: installed })
    render(<Onboarding onDone={vi.fn()} />)
    const name = await screen.findByLabelText('Name')
    expect(name).toHaveValue(IDENTITY.assistantName)
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: /Friendly/ }))
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled()
    await userEvent.clear(name)
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    await userEvent.type(name, 'Ada')
    await userEvent.type(screen.getByLabelText('What do you do?'), 'bakery, 4 people')
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'assistant', assistantName: 'Ada', tone: 'friendly', business: 'bakery, 4 people' })
  })

})

describe('team step', () => {
  it('team bundle selects all three; skip sends empty', async () => {
    const m = mockWizardApi({ state: obState({ step: 'team' }), info: installed })
    render(<Onboarding onDone={vi.fn()} />)
    const bundle = await screen.findByRole('button', { name: /Agency bundle/ })
    for (const n of [/Developer/, /Writer/, /Researcher/]) expect(screen.getByRole('button', { name: n })).toHaveAttribute('aria-pressed', 'false')
    await userEvent.click(bundle)
    for (const n of [/Developer/, /Writer/, /Researcher/]) expect(screen.getByRole('button', { name: n })).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(bundle)
    expect(screen.getByRole('button', { name: /Writer/ })).toHaveAttribute('aria-pressed', 'false')
    await userEvent.click(screen.getByRole('button', { name: 'Skip, later on the Bots page' }))
    expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'team', team: [] })
  })

  it('team failures are listed and Next stays enabled', async () => {
    const after = obState({ step: 'phone', draft: { ...obState().draft, team: ['developer', 'writer'] }, teamCreated: ['developer'] })
    const m = mockWizardApi({ state: obState({ step: 'team' }), info: installed })
    m.api.onboardingAdvance.mockResolvedValueOnce({ ok: true, state: after })
    render(<Onboarding onDone={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: /Developer/ }))
    await userEvent.click(screen.getByRole('button', { name: /Writer/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'team', team: ['developer', 'writer'] })
    expect(await screen.findByText(/Couldn't create: Writer/)).toBeInTheDocument()
    const next = screen.getByRole('button', { name: 'Next' })
    expect(next).toBeEnabled()
    await userEvent.click(next)
    expect(await screen.findByRole('heading', { name: 'Phone' })).toBeInTheDocument()
    expect(m.api.onboardingAdvance).toHaveBeenCalledTimes(1)
  })
})

describe('phone step', () => {
  it('phone defaults to Later; Pair now shows the pairing section', async () => {
    const extra = {
      mobileStatus: vi.fn(async () => ({ enabled: false, url: null, tailscale: {}, error: null })),
      mobileDevices: vi.fn(async () => []),
      onMobileDevicesChanged: vi.fn(() => () => undefined)
    }
    const m = mockWizardApi({ state: obState({ step: 'phone' }), info: installed, extra })
    render(<Onboarding onDone={vi.fn()} />)
    expect(await screen.findByText('Do you want to reach it from your phone too?')).toBeInTheDocument()
    const later = screen.getByRole('button', { name: 'Later' })
    expect(later).toHaveClass('is-primary')
    await userEvent.click(screen.getByRole('button', { name: 'Pair now' }))
    await waitFor(() => expect(extra.mobileStatus).toHaveBeenCalled())
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'phone' })
  })
})

describe('first task step', () => {
  it('first task sends the prefilled message and advances with the storedId', async () => {
    const m = mockWizardApi({ state: obState({ step: 'firstTask' }), info: installed })
    m.api.onboardingFirstTask.mockResolvedValueOnce({ storedId: 's42' })
    render(<Onboarding onDone={vi.fn()} />)
    expect(await screen.findByText('Done. Ask your main assistant for something.')).toBeInTheDocument()
    const box = screen.getByRole('textbox')
    expect(box).toHaveValue("Introduce yourself briefly and ask what I'm working on.")
    await userEvent.type(box, ' In short.')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(m.api.onboardingFirstTask).toHaveBeenCalledWith("Introduce yourself briefly and ask what I'm working on. In short.")
    await waitFor(() => expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'firstTask', storedId: 's42' }))
    expect(sessionStorage.getItem('nisso.onboarding.openSession')).toBe('s42')
  })

  it('first task error shows the log and retry buttons', async () => {
    const m = mockWizardApi({ state: obState({ step: 'firstTask' }), info: installed })
    m.api.onboardingFirstTask.mockRejectedValueOnce(new Error('⟦onboarding.noReply⟧{}')).mockResolvedValueOnce({ storedId: 's2' })
    render(<Onboarding onDone={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Send' }))
    expect(await screen.findByText('No reply within 60 seconds. Check the engine log and try again.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Open the log' }))
    expect(m.api.engineOpenLogs).toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'firstTask', storedId: 's2' }))
    expect(m.api.onboardingFirstTask).toHaveBeenCalledTimes(2)
  })

  it('final step renders in English', async () => {
    mockWizardApi({ state: obState({ step: 'firstTask' }), info: installed })
    render(
      <I18nProvider lang="en">
        <Onboarding onDone={vi.fn()} />
      </I18nProvider>
    )
    expect(await screen.findByText('Done. Ask your main assistant for something.')).toBeInTheDocument()
    expect(screen.getByRole('textbox')).toHaveValue("Introduce yourself briefly and ask what I'm working on.")
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument()
  })
})
