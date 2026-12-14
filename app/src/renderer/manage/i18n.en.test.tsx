import { render, screen } from '@testing-library/react'
import { createI18n } from '../../shared/i18n'
import type { NissoApi } from '../../shared/ipc'
import { I18nProvider } from '../i18n/I18nProvider'
import { McpTab } from './McpTab'
import { profileLabel } from './ProfileSelect'

// The suite runs in Hungarian; this file renders the MCP tab under English.
afterAll(() => {
  createI18n('hu')
})

test('the MCP tab shows its English copy', async () => {
  window.nisso = { adminMcpServers: vi.fn(async () => []) } as unknown as NissoApi
  render(
    <I18nProvider lang="en">
      <McpTab />
    </I18nProvider>
  )
  expect(screen.getByRole('heading', { name: 'MCP servers' })).toBeInTheDocument()
  expect(screen.getByText('Applies to new sessions.')).toBeInTheDocument()
  expect(await screen.findByText('No MCP servers.')).toBeInTheDocument()
})

test('the default profile label follows the language', () => {
  const inst = createI18n('en', { react: false })
  const p = { name: 'default', displayName: 'x', isDefault: true } as Parameters<typeof profileLabel>[0]
  expect(profileLabel(p, inst.t)).toBe('x (default)')
  expect(profileLabel({ ...p, displayName: '' }, inst.t)).toBe('Nisso (default)')
})
