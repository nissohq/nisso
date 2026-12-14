import { fireEvent, render, screen } from '@testing-library/react'
import type { NissoApi } from '../../../shared/ipc'
import { ManagedProfileContext } from '../../manage/ManagedProfile'
import { AllowlistSection } from './AllowlistSection'

function mount(api: Partial<NissoApi>) {
  window.nisso = api as NissoApi
  render(
    <ManagedProfileContext.Provider value={{ profile: 'mira', setProfile: () => {} }}>
      <AllowlistSection />
    </ManagedProfileContext.Provider>
  )
}

test('lists the entries and removes one', async () => {
  const allowlistRemove = vi.fn(async () => ['git push'])
  mount({ allowlistGet: vi.fn(async () => ['rm -rf x', 'git push']), allowlistRemove })
  expect(await screen.findByText('rm -rf x')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Remove: rm -rf x' }))
  await vi.waitFor(() => expect(screen.queryByText('rm -rf x')).not.toBeInTheDocument())
  expect(allowlistRemove).toHaveBeenCalledWith('mira', 'rm -rf x')
  expect(screen.getByText('git push')).toBeInTheDocument()
})

test('empty list says so', async () => {
  mount({ allowlistGet: vi.fn(async () => []) })
  expect(await screen.findByText('No always-allowed commands.')).toBeInTheDocument()
})

test('an unsafe config shows the error and no list', async () => {
  mount({ allowlistGet: vi.fn(async () => { throw new Error('[http] The settings file (config.yaml) is broken, so I do not change it.') }) })
  expect(await screen.findByRole('alert')).toHaveTextContent('is broken')
  expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull()
})
