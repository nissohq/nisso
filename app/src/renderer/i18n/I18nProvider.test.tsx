import { act, render, screen } from '@testing-library/react'
import type { NissoApi } from '../../shared/ipc'
import type { Lang } from '../../shared/i18n'
import { I18nProvider, useT } from './I18nProvider'

function Label() {
  const { t } = useT()
  return <span>{t('common.language.auto')}</span>
}

test('the provider follows the onLanguage push and unsubscribes on unmount', async () => {
  let push: ((l: Lang) => void) | null = null
  const off = vi.fn()
  window.nisso = { onLanguage: vi.fn((cb: (l: Lang) => void) => ((push = cb), off)) } as unknown as NissoApi
  const view = render(
    <I18nProvider lang="hu">
      <Label />
    </I18nProvider>
  )
  expect(screen.getByText('Automatikus')).toBeInTheDocument()
  await act(async () => push!('en'))
  expect(screen.getByText('Automatic')).toBeInTheDocument()
  view.unmount()
  expect(off).toHaveBeenCalled()
})

test('the provider works without a bridge that pushes the language', () => {
  window.nisso = {} as unknown as NissoApi
  render(
    <I18nProvider lang="hu">
      <Label />
    </I18nProvider>
  )
  expect(screen.getByText('Automatikus')).toBeInTheDocument()
})
