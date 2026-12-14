import { render, screen } from '@testing-library/react'
import { createI18n } from '../../shared/i18n'
import type { NissoApi } from '../../shared/ipc'
import { I18nProvider } from '../i18n/I18nProvider'
import { NavProvider, type Nav } from '../shell/Nav'
import { PaneHostProvider } from '../shell/PaneHost'
import { dayLabel, whenLabel } from './appsUtil'
import { PublishedAppsPage } from './PublishedAppsPage'

// The suite runs in Hungarian; this file renders the published apps page under English.
afterAll(() => {
  createI18n('hu')
})

test('the published apps page shows its English copy', async () => {
  window.nisso = {
    appsList: vi.fn(async () => []),
    onAppsChanged: vi.fn(() => () => undefined),
    bots: vi.fn(async () => []),
    botProfiles: vi.fn(async () => []),
    onConn: vi.fn(() => () => undefined)
  } as unknown as NissoApi
  const nav: Nav = { route: 'apps', navigate: vi.fn(), openSession: vi.fn(), openBot: vi.fn(), openFile: vi.fn(), consumeReveal: vi.fn() }
  const host = { open: vi.fn(), close: vi.fn(), openItem: vi.fn(), openTask: vi.fn(), selectedKey: null }
  render(
    <I18nProvider lang="en">
      <NavProvider value={nav}>
        <PaneHostProvider value={host}>
          <PublishedAppsPage />
        </PaneHostProvider>
      </NavProvider>
    </I18nProvider>
  )
  expect(await screen.findByRole('heading', { name: 'Published apps' })).toBeInTheDocument()
  expect(await screen.findByText('No published app yet.')).toBeInTheDocument()
  expect(screen.getByText('Ask a bot to build one.')).toBeInTheDocument()
})

test('day labels follow the language', () => {
  const inst = createI18n('en', { react: false })
  const now = Date.UTC(2026, 11, 9, 12)
  expect(whenLabel((now - 86_400_000) / 1000, inst.t, 'en', now)).toBe('yesterday')
  expect(dayLabel(now / 1000, inst.t, 'en', now)).toBe('today')
})
