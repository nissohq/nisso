import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { OnboardingState } from '../../../shared/onboarding'
import { resetImportStore } from '../../importer/importStore'
import { mockImportApi, stateOf } from '../../importer/testApi'
import { Onboarding } from '../Onboarding'
import { mockWizardApi, obState } from '../testApi'

const STEPS: OnboardingState['steps'] = ['owner', 'mode', 'model', 'import', 'folders', 'assistant', 'team', 'phone', 'firstTask']

beforeEach(() => {
  localStorage.clear()
  resetImportStore()
})

function mount(o: Parameters<typeof mockImportApi>[0] = {}) {
  const imp = mockImportApi(o)
  const { engineInfo: _e, ...extra } = imp.api
  const m = mockWizardApi({ state: obState({ step: 'import', steps: STEPS }), extra })
  render(<Onboarding onDone={vi.fn()} />)
  return { ...m, imp }
}

it('"Bring over" starts the import and then moves the wizard on', async () => {
  const m = mount()
  await screen.findByRole('checkbox', { name: 'Developer' })
  await userEvent.click(screen.getByRole('button', { name: 'Bring over' }))
  await waitFor(() => expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'import' }))
  expect(m.imp.api.importStart).toHaveBeenCalledTimes(1)
  expect(m.api.onboardingAdvance).toHaveBeenCalledTimes(1)
})

it('"Skip" moves on and writes nothing', async () => {
  const m = mount()
  await userEvent.click(await screen.findByRole('button', { name: 'Skip' }))
  expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'import' })
  expect(m.imp.api.importStart).not.toHaveBeenCalled()
})

it('back on the step during the run, it shows the run and lets the user go on', async () => {
  const m = mount({ state: stateOf() })
  expect(await screen.findByText(/Bringing over conversations: Office Anna/)).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Next' }))
  expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'import' })
})

it('the later steps show the run with a Stop button', async () => {
  const m = mount({ state: stateOf() })
  await screen.findByText(/Bringing over conversations: Office Anna/)
  act(() => m.pushState(obState({ step: 'folders', steps: STEPS })))
  expect(await screen.findByText(/Bringing over conversations: Office Anna/)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()
})
