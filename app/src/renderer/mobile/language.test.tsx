import type { AppPrefs } from '../../shared/admin'
import type { Lang } from '../../shared/i18n'
import { act, render, screen } from '@testing-library/react'
import { createI18n } from '../../shared/i18n'
import { setErrorTranslator } from '../../shared/i18n/errors'
import { I18nProvider, useT } from '../i18n/I18nProvider'
import { LANG_KEY, initialPhoneLanguage, syncPhoneLanguage, usePhoneLanguage, type PhoneLanguageClient } from './language'

function memStorage(init: Record<string, string> = {}): Storage {
  const m = new Map(Object.entries(init))
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
    key: () => null,
    get length() {
      return m.size
    }
  } as Storage
}

describe('initialPhoneLanguage', () => {
  it('uses the language the phone stored last', () => {
    expect(initialPhoneLanguage(memStorage({ [LANG_KEY]: 'en' }), 'hu-HU')).toBe('en')
  })
  it('else the browser language resolved to a supported one, else English', () => {
    expect(initialPhoneLanguage(memStorage(), 'hu-HU')).toBe('hu')
    expect(initialPhoneLanguage(memStorage(), 'fr-FR')).toBe('en')
    expect(initialPhoneLanguage(memStorage({ [LANG_KEY]: 'xx' }), 'hu')).toBe('hu')
    expect(initialPhoneLanguage(null, undefined)).toBe('en')
  })
})

describe('syncPhoneLanguage', () => {
  function fakeClient(prefs: () => Promise<Partial<AppPrefs>>) {
    let link: ((s: 'up' | 'down') => void) | null = null
    let push: ((l: Lang) => void) | null = null
    const client: PhoneLanguageClient = {
      onLink: (cb) => {
        link = cb
        cb('down')
        return () => (link = null)
      },
      api: {
        getAppPrefs: vi.fn(() => prefs() as Promise<AppPrefs>),
        onLanguage: (cb) => {
          push = cb
          return () => (push = null)
        }
      }
    }
    return { client, up: () => link?.('up'), down: () => link?.('down'), push: (l: Lang) => push?.(l) }
  }

  it('asks the Mac on every link up (pairing and each reconnect), stores and applies the answer', async () => {
    const storage = memStorage()
    const apply = vi.fn()
    let lang = 'en'
    const c = fakeClient(async () => ({ languageResolved: lang }))
    const off = syncPhoneLanguage(c.client, storage, apply)
    expect(c.client.api.getAppPrefs).not.toHaveBeenCalled() // link is down: nothing waits on the Mac
    c.up()
    await vi.waitFor(() => expect(apply).toHaveBeenLastCalledWith('en'))
    expect(storage.getItem(LANG_KEY)).toBe('en')
    c.down()
    lang = 'hu'
    c.up()
    await vi.waitFor(() => expect(apply).toHaveBeenLastCalledWith('hu'))
    expect(c.client.api.getAppPrefs).toHaveBeenCalledTimes(2)
    off()
  })

  it('stores a pushed language and ignores failures and unknown codes', async () => {
    const storage = memStorage({ [LANG_KEY]: 'hu' })
    const apply = vi.fn()
    const c = fakeClient(async () => {
      throw new Error('offline')
    })
    syncPhoneLanguage(c.client, storage, apply)
    c.up()
    await Promise.resolve()
    c.push('en')
    expect(storage.getItem(LANG_KEY)).toBe('en')
    expect(apply).toHaveBeenLastCalledWith('en')
    c.push('xx')
    expect(storage.getItem(LANG_KEY)).toBe('en')
    expect(apply).toHaveBeenCalledTimes(1)
  })
})

describe('usePhoneLanguage', () => {
  afterEach(() => {
    createI18n('hu')
    setErrorTranslator(null)
  })

  it('renders at once in the start language, then switches when the Mac answers', async () => {
    let link: ((s: 'up' | 'down') => void) | null = null
    let answer: (p: AppPrefs) => void = () => {}
    const client: PhoneLanguageClient = {
      onLink: (cb) => ((link = cb), cb('down'), () => {}),
      api: { getAppPrefs: () => new Promise<AppPrefs>((r) => (answer = r)), onLanguage: () => () => {} }
    }
    function Label() {
      const { t } = useT()
      usePhoneLanguage(client, null)
      return <span>{t('common.language.auto')}</span>
    }
    render(
      <I18nProvider lang="hu">
        <Label />
      </I18nProvider>
    )
    expect(screen.getByText('Automatikus')).toBeInTheDocument()
    await act(async () => link!('up'))
    await act(async () => answer({ languageResolved: 'en' } as AppPrefs))
    expect(screen.getByText('Automatic')).toBeInTheDocument()
  })
})
