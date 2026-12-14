import { fireEvent, render, screen } from '@testing-library/react'
import type { EnvKey } from '../../../shared/admin'
import type { NissoApi } from '../../../shared/ipc'
import { ManagedProfileContext } from '../../manage/ManagedProfile'
import { KeysTab } from './KeysTab'

const key = (k: string, isSet: boolean): EnvKey => ({ key: k, isSet, redacted: isSet ? 'sk-…1234' : '', description: '', url: null, category: '', isPassword: true, custom: false, advanced: false, provider: 'X' })

function mount(cards = false) {
  const api = {
    adminEnvKeys: vi.fn(async () => [key('A_KEY', true), key('B_KEY', false)]),
    adminSetEnvKey: vi.fn(async () => {}),
    adminDeleteEnvKey: vi.fn(async () => {})
  }
  window.nisso = api as unknown as NissoApi
  render(<ManagedProfileContext.Provider value={{ profile: 'nim', setProfile: () => {} }}><KeysTab cards={cards} /></ManagedProfileContext.Provider>)
  return api
}

afterEach(() => {
  delete (window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__
})

test('on mobile, no control calls adminSetEnvKey or adminDeleteEnvKey', async () => {
  ;(window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__ = true
  const api = mount()
  expect(await screen.findByText('A_KEY')).toBeInTheDocument()
  expect(screen.getByText('sk-…1234')).toBeInTheDocument()
  for (const b of screen.queryAllByRole('button')) fireEvent.click(b)
  expect(screen.getByText('Mac only')).toBeInTheDocument()
  for (const n of ['Replace', 'Set up', 'Delete', 'Add']) expect(screen.queryByRole('button', { name: n })).toBeNull()
  expect(screen.queryByText('New key')).toBeNull()
  expect(api.adminSetEnvKey).not.toHaveBeenCalled()
  expect(api.adminDeleteEnvKey).not.toHaveBeenCalled()
})

test('on desktop the edit, delete and add controls stay', async () => {
  mount()
  expect(await screen.findByRole('button', { name: 'Replace' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument()
  expect(screen.queryByText('Mac only')).toBeNull()
})

test('cards (bot page): an unset key is reachable with "Unset ones too" or a search, and can be set', async () => {
  const api = mount(true)
  expect(await screen.findByText('A_KEY')).toBeInTheDocument()
  expect(screen.queryByText('B_KEY')).toBeNull()
  fireEvent.click(screen.getByRole('checkbox', { name: 'Unset ones too' }))
  expect(screen.getByText('B_KEY')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('checkbox', { name: 'Unset ones too' }))
  expect(screen.queryByText('B_KEY')).toBeNull()
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search keys' }), { target: { value: 'b_k' } })
  expect(screen.getByText('B_KEY')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Set up' }))
  fireEvent.change(screen.getByLabelText('New value of B_KEY'), { target: { value: 'v' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(api.adminSetEnvKey).toHaveBeenCalledWith('B_KEY', 'v', 'nim')
})
