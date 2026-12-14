import { render, screen } from '@testing-library/react'
import { createI18n } from '../../shared/i18n'
import { I18nProvider } from '../i18n/I18nProvider'
import { formatSize } from './FileViewer'
import { UrlView } from './UrlView'

// The suite runs in Hungarian; this file renders the viewers under English.
afterAll(() => {
  createI18n('hu')
})

test('the url viewer and the size format use English copy', () => {
  window.nisso = { openExternal: vi.fn(async () => undefined) } as unknown as typeof window.nisso
  render(
    <I18nProvider lang="en">
      <UrlView url="https://example.com/page" />
    </I18nProvider>
  )
  expect(screen.getByText('This address does not open inside the app.')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Open in browser' })).toBeInTheDocument()
  expect(formatSize(12697, 'en')).toBe('12.4 KB')
})
