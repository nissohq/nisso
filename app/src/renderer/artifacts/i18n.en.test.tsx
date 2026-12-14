import { render, screen } from '@testing-library/react'
import { createI18n } from '../../shared/i18n'
import { I18nProvider } from '../i18n/I18nProvider'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'
import { ArtifactList } from './ArtifactList'
import type { Artifact } from './extract'

// The suite runs in Hungarian; this file renders the artifact list under English.
afterAll(() => {
  createI18n('hu')
})

test('the artifact list groups under English headings', () => {
  const artifacts: Artifact[] = [
    { key: 'file:/a.md', kind: 'file', title: 'a.md', path: '/a.md', messageId: 'm1' },
    { key: 'image:/k.png', kind: 'image', title: 'k.png', path: '/k.png', messageId: 'm1' }
  ]
  const host = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null } as PaneHost
  render(
    <I18nProvider lang="en">
      <PaneHostProvider value={host}>
        <ArtifactList artifacts={artifacts} />
      </PaneHostProvider>
    </I18nProvider>
  )
  expect(screen.getAllByRole('heading').map((h) => h.textContent)).toEqual(['Files', 'Images'])
})
