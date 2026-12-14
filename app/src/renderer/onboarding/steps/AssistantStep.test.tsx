import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { resetImportStore } from '../../importer/importStore'
import { Onboarding } from '../Onboarding'
import { mockWizardApi, obState } from '../testApi'

beforeEach(resetImportStore)

const mount = (importedPersona: boolean) => {
  const m = mockWizardApi({ state: obState({ step: 'assistant', importedPersona }) })
  render(<Onboarding onDone={vi.fn()} />)
  return m
}
const name = async (v: string) => {
  const input = await screen.findByLabelText('Name')
  await userEvent.clear(input)
  await userEvent.type(input, v)
}
const next = () => userEvent.click(screen.getByRole('button', { name: 'Next' }))

it('the assistant step hides tone and business until "Write a new personality instead"', async () => {
  const m = mount(true)
  await name('Clara')
  expect(screen.queryByRole('button', { name: /Short and to the point/ })).toBeNull()
  expect(document.getElementById('ob-business')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Write a new personality instead' }))
  expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
  await userEvent.click(screen.getByRole('button', { name: /Short and to the point/ }))
  await userEvent.type(document.getElementById('ob-business')!, 'flower shop')
  await next()
  expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'assistant', assistantName: 'Clara', tone: 'concise', business: 'flower shop', confirm: true })
})

it('with the brought personality only the name is sent', async () => {
  const m = mount(true)
  await name('Clara')
  await next()
  expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'assistant', assistantName: 'Clara' })
})

it('a change of mind goes back to the brought personality', async () => {
  const m = mount(true)
  await name('Clara')
  await userEvent.click(screen.getByRole('button', { name: 'Write a new personality instead' }))
  await userEvent.click(screen.getByRole('button', { name: 'Keep the one I brought over' }))
  await next()
  expect(m.api.onboardingAdvance).toHaveBeenCalledWith({ step: 'assistant', assistantName: 'Clara' })
})

it('without one the step is as before', async () => {
  mount(false)
  expect(await screen.findByRole('button', { name: /Short and to the point/ })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Write a new personality instead' })).toBeNull()
})
