import { render, screen } from '@testing-library/react'
import { createI18n } from '../../shared/i18n'
import type { NissoApi } from '../../shared/ipc'
import { I18nProvider } from '../i18n/I18nProvider'
import { NavProvider, type Nav } from '../shell/Nav'
import { SettingsPage } from './SettingsPage'
import { formatTokens, formatUsd } from './UsageSection'
import { resetSettingsSectionCache } from './sectionStore'

// The suite runs in Hungarian; this file renders the settings page under English.
afterAll(() => {
  createI18n('hu')
})

test('the settings page shows its English copy', async () => {
  window.localStorage.clear()
  resetSettingsSectionCache()
  window.nisso = {
    adminProfiles: vi.fn(async () => []),
    getAppPrefs: vi.fn(async () => ({
      launchAtLogin: false, launchAtLoginAvailable: true, notificationsEnabled: true, briefTime: '08:00', hiddenBots: [],
      language: 'auto', languageResolved: 'en', ownerName: 'Ann', documentRoots: [], engineMode: 'external', onboardingStatus: 'done'
    })),
    mobileStatus: vi.fn(async () => ({ enabled: false, url: null, tailscale: {}, error: null })),
    mobileDevices: vi.fn(async () => []),
    onMobileDevicesChanged: vi.fn(() => () => undefined),
    bots: vi.fn(async () => [{ name: 'default', displayName: 'Nisso', state: 'idle' }]),
    botProfiles: vi.fn(async () => []),
    onConn: vi.fn(() => () => undefined),
    inbox: vi.fn(async () => []),
    onInbox: vi.fn(() => () => undefined)
  } as unknown as NissoApi
  const nav: Nav = { route: 'home', navigate: vi.fn(), openSession: vi.fn(), openBot: vi.fn(), openFile: vi.fn(), consumeReveal: vi.fn() }
  render(
    <I18nProvider lang="en">
      <NavProvider value={nav}>
        <SettingsPage />
      </NavProvider>
    </I18nProvider>
  )
  expect(screen.getByRole('navigation', { name: 'Settings sections' })).toBeInTheDocument()
  expect(screen.getByRole('heading', { level: 2, name: 'General' })).toBeInTheDocument()
  expect(screen.getByText('Morning brief')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument()
})

test('number formats follow the language', () => {
  expect(formatTokens(1_400_000, 'en')).toBe('1.4 M')
  expect(formatUsd(14.2, 'en')).toBe('$14.20')
})
