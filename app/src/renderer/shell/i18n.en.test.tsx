import { render, screen } from '@testing-library/react'
import { createI18n } from '../../shared/i18n'
import { I18nProvider } from '../i18n/I18nProvider'
import { TabBar } from '../mobile/TabBar'
import { messageTime } from '../ui/messageTime'
import { relativeTime } from '../ui/relativeTime'
import { ConnectionBanner } from './ConnectionBanner'
import { remainingText } from './SubscriptionUsage'

// The suite runs in Hungarian; this file renders the shell, mobile and ui helpers under English.
afterAll(() => {
  createI18n('hu')
})

const en = createI18n('en', { react: false })
const t = en.t.bind(en)

test('the connection banner reads in English', () => {
  render(
    <I18nProvider lang="en">
      <ConnectionBanner onRestart={async () => {}} />
    </I18nProvider>
  )
  expect(screen.getByText('The engine is unreachable')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Restart' })).toBeInTheDocument()
})

test('the phone tab bar reads in English', () => {
  render(
    <I18nProvider lang="en">
      <TabBar active="inbox" badge={3} onSelect={() => {}} onNew={() => {}} />
    </I18nProvider>
  )
  expect(screen.getByRole('navigation', { name: 'Main navigation' })).toBeInTheDocument()
  expect(screen.getByText('Needs you')).toBeInTheDocument()
  expect(screen.getByLabelText('3 pending')).toBeInTheDocument()
})

test('relative and message times read in English', () => {
  const now = Date.UTC(2026, 11, 9, 12, 0, 0)
  expect(relativeTime(now / 1000 - 180, now, 'en', t)).toBe('3 min ago')
  expect(relativeTime(now / 1000 - 2 * 86400, now + 3600_000, 'en', t)).toBe('2 days ago')
  expect(messageTime(now / 1000 - 30, now, 'en', t)).toBe('just now')
  expect(messageTime(now / 1000 - 300, now, 'en', t)).toBe('5 min ago')
})

test('the usage countdown reads in English', () => {
  const now = Date.now()
  render(<I18nProvider lang="en">{null}</I18nProvider>)
  expect(remainingText(new Date(now + 2 * 3600_000 + 14 * 60_000).toISOString(), now)).toBe('2h 14m')
})
