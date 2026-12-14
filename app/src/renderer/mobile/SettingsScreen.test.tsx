import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { NissoApi } from '../../shared/ipc'
import { SettingsScreen } from './SettingsScreen'

const prof = (name: string) => ({ name, displayName: name, isDefault: name === 'default', model: null, provider: null, skillCount: 0, description: null })

beforeEach(() => {
  ;(window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__ = true
  window.location.hash = '#/more/settings'
})
afterEach(() => {
  delete (window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__
  window.location.hash = ''
})

test('a list of the sections that work from the phone; a tap opens one', () => {
  window.nisso = {} as NissoApi
  render(<SettingsScreen />)
  for (const n of ['This phone', 'General', 'Model', 'Appearance', 'Usage', 'Skills', 'MCP', 'Memory', 'Vault']) expect(screen.getByRole('button', { name: n })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Updates|Engine/ })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Skills' }))
  expect(window.location.hash).toBe('#/more/settings/skills')
})

test('Skills follows the picked profile', async () => {
  const api = { adminSkills: vi.fn(async () => []), adminProfiles: vi.fn(async () => [prof('default'), prof('marketing')]) }
  window.nisso = api as unknown as NissoApi
  render(<SettingsScreen path={['skills']} />)
  expect(screen.getByRole('heading', { name: 'Skills' })).toBeInTheDocument()
  await screen.findByRole('option', { name: 'marketing' })
  fireEvent.change(screen.getByLabelText('Active profile'), { target: { value: 'marketing' } })
  await waitFor(() => expect(api.adminSkills).toHaveBeenCalledWith('marketing'))
})

test('an unknown or Mac-only section shows the list', () => {
  window.nisso = {} as NissoApi
  render(<SettingsScreen path={['updates']} />)
  expect(screen.getByRole('button', { name: 'General' })).toBeInTheDocument()
})
