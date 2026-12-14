import { describe, expect, it } from 'vitest'
import { createInstance } from 'i18next'
import { createI18n, resolveLanguage } from './index'
import { intlTag, isLanguageSetting, isSupportedLang, languagesFromGlob, LANGUAGE_META, SUPPORTED_LANGS } from './lang'
import { formatDate, formatNumber, formatRelative, formatTime } from './format'

describe('resolveLanguage', () => {
  it('auto follows the OS locale, defaulting to en', () => {
    expect(resolveLanguage('auto', 'hu-HU')).toBe('hu')
    expect(resolveLanguage('auto', 'en-GB')).toBe('en')
    expect(resolveLanguage('auto', 'de')).toBe('en')
  })
  it('an explicit setting wins over the OS locale', () => {
    expect(resolveLanguage('en', 'hu')).toBe('en')
    expect(resolveLanguage('hu', 'en-US')).toBe('hu')
  })
})

describe('createI18n', () => {
  it('translates with the bundled locale files', () => {
    expect(createI18n('hu').t('common.language.auto')).toBe('Automatikus')
    expect(createI18n('en').t('common.language.auto')).toBe('Automatic')
  })

  it('missing key falls back to en then to hu, never the key', async () => {
    const i = createInstance()
    await i.init({
      lng: 'en',
      fallbackLng: ['en', 'hu'],
      returnNull: false,
      parseMissingKeyHandler: () => '',
      resources: {
        hu: { translation: { x: { y: 'csak magyar' } } },
        en: { translation: {} }
      }
    })
    expect(i.t('x.y')).toBe('csak magyar')
    expect(i.t('nowhere.at.all')).toBe('')
  })

  it('a key missing everywhere in the real instance is empty, not the key', () => {
    expect(createI18n('hu').t('nowhere.at.all')).toBe('')
  })
})

describe('format', () => {
  const d = new Date('2026-12-09T12:00:00Z')
  it('formats long dates per language', () => {
    expect(formatDate(d, 'hu', 'long')).toContain('december')
    expect(formatDate(d, 'en', 'long')).toContain('December')
  })
  it('formats short dates, times and numbers per locale', () => {
    expect(formatDate(d, 'en', 'short')).toContain('12')
    expect(formatTime(d, 'hu')).toMatch(/\d{1,2}:\d{2}/)
    expect(formatNumber(1234.5, 'en')).toBe('1,234.5')
    expect(formatNumber(1234.5, 'hu').replace(/\s/g, '')).toBe('1234,5')
  })
  it('formats relative time per language from the keyed strings', () => {
    const now = new Date('2026-12-09T12:00:00Z')
    const t = (lang: 'hu' | 'en') => {
      const inst = createI18n(lang, { react: false })
      return (k: string, o?: { count?: number }) => inst.t(k, o ?? {}) as string
    }
    const three = new Date('2026-12-09T09:00:00Z')
    expect(formatRelative(three, now, 'en', t('en'))).toBe('3 hours ago')
    expect(formatRelative(three, now, 'hu', t('hu'))).toBe('3 órája')
    expect(formatRelative(new Date('2026-12-09T11:57:00Z'), now, 'hu', t('hu'))).toBe('3 perce')
    expect(formatRelative(new Date('2026-12-06T12:00:00Z'), now, 'en', t('en'))).toBe('3 days ago')
  })
})

describe('data-driven language list', () => {
  const meta = (name: string, intl: string) => ({ default: { name, intl } })
  const fake = languagesFromGlob({
    '../../locales/en/meta.json': meta('English', 'en-US'),
    '../../locales/hu/meta.json': meta('Magyar', 'hu-HU'),
    '../../locales/de/meta.json': meta('Deutsch', 'de-DE')
  })
  const langs = Object.keys(fake).sort()

  it('discovers the real folders', () => {
    expect(SUPPORTED_LANGS).toEqual(expect.arrayContaining(['en', 'hu']))
    expect(LANGUAGE_META.hu).toEqual({ name: 'Magyar', intl: 'hu-HU' })
    expect(intlTag('en')).toBe('en-US')
  })
  it('a new locale folder becomes selectable, resolvable and valid with no code change', () => {
    expect(langs).toEqual(['de', 'en', 'hu'])
    expect(fake.de.name).toBe('Deutsch')
    expect(isLanguageSetting('de', langs)).toBe(true)
    expect(resolveLanguage('auto', 'de-AT', langs)).toBe('de')
    expect(resolveLanguage('auto', 'fr-FR', langs)).toBe('en')
  })
  it('rejects unknown codes', () => {
    expect(isSupportedLang('xx')).toBe(false)
    expect(isLanguageSetting('xx')).toBe(false)
    expect(isLanguageSetting('auto')).toBe(true)
    expect(isLanguageSetting(5)).toBe(false)
  })
})
