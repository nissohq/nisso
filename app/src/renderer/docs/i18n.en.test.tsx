import { render, screen } from '@testing-library/react'
import { createI18n } from '../../shared/i18n'
import type { DocVersion } from '../../shared/docs'
import { I18nProvider } from '../i18n/I18nProvider'
import { DocPanel } from './DocPanel'
import { filterSlash } from './engine'
import { whenLabel } from './format'

// The suite runs in Hungarian; this file renders the docs side panel under English.
afterAll(() => {
  createI18n('hu')
})

const version = (over: Partial<DocVersion>): DocVersion => ({ id: 'v1', author: 'Te', at: Date.now() - 5 * 60_000, kind: 'edit', ...over }) as DocVersion

test('the history panel shows its English copy', () => {
  render(
    <I18nProvider lang="en">
      <DocPanel
        tab="history"
        onTab={vi.fn()}
        onClose={vi.fn()}
        path="/d/a.md"
        versions={[version({ id: 'v1' }), version({ id: 'v0', kind: 'create' })]}
        names={(n) => n}
        preview={null}
        onPreview={vi.fn()}
        onRestore={vi.fn()}
        onOpenDoc={vi.fn()}
        onOpenFile={vi.fn()}
      />
    </I18nProvider>
  )
  expect(screen.getByRole('tab', { name: 'History' })).toBeInTheDocument()
  expect(screen.getAllByText('You')).toHaveLength(2)
  expect(screen.getByRole('button', { name: 'Restore' })).toBeInTheDocument()
})

test('relative times and the slash menu search follow the language', () => {
  const inst = createI18n('en', { react: false })
  const now = Date.now()
  expect(whenLabel(now - 12 * 60_000, inst.t, 'en', now)).toBe('12 min ago')
  expect(filterSlash('heading', inst.t).map((i) => i.kind)).toEqual(['h1', 'h2', 'h3'])
})
