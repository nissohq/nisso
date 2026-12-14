// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { createI18n } from './i18n'
import { setErrorTranslator } from './i18n/errors'
import { FILTER_LABEL_KEY, SEVERITY_KEY, STUCK_KIND_KEY, itemTitle, snoozeOptions, stuckKindLabel, type InboxItem } from './inbox'
import { reasonOf } from './inboxText'
import { signalLine } from './signals'
import { docSizeLabel, changeSummary } from './markdown'
import { IDENTITY } from './identity'

const hu = createI18n('hu', { react: false })
const en = createI18n('en', { react: false })
const item = (o: Partial<InboxItem> = {}): InboxItem => ({ key: 'k', kind: 'done', title: 'Old title', who: 'nim', at: 1, ...o })
afterEach(() => setErrorTranslator(null))
const useHu = () => setErrorTranslator((k, o) => hu.t(k, o) as string)

describe('shared kind labels are keys, not Hungarian', () => {
  const maps = { STUCK_KIND_KEY, SEVERITY_KEY, FILTER_LABEL_KEY }
  for (const [name, map] of Object.entries(maps)) {
    it(`${name} values are dotted keys that resolve in hu and en`, () => {
      for (const key of Object.values(map)) {
        expect(key).toMatch(/^inbox\.[A-Za-z.]+$/)
        expect(hu.t(key), key).not.toBe(key)
        expect(en.t(key), key).not.toBe(key)
      }
    })
  }
  it('the stuck kind covers every diagnostic kind the engine dashboard sends', () => {
    expect(Object.keys(STUCK_KIND_KEY)).toContain('stranded_in_ready')
    expect(Object.keys(STUCK_KIND_KEY)).toHaveLength(11)
  })
})

describe('inbox item title', () => {
  it('old items without titleKey render their stored title', () => {
    expect(itemTitle(item())).toBe('Old title')
  })
  it('a titleKey wins, in the live language', () => {
    const i = item({ titleKey: 'inbox.title.engineDown' })
    expect(itemTitle(i)).toBe("The engine won't start")
    useHu()
    expect(itemTitle(i)).toBe('A motor nem indul')
  })
})

describe('helpers follow the live language', () => {
  it('English by default, Hungarian when the UI is Hungarian', () => {
    expect(reasonOf(item({ kind: 'skill' }))).toBe('Learned a new skill')
    expect(stuckKindLabel('nope')).toBe('Stuck task')
    expect(signalLine({ type: '2fa', origin: 'x.hu' } as never)).toBe('2FA code needed: x.hu')
    expect(docSizeLabel('a b c')).toBe('3 words')
    expect(changeSummary('# A\n\nx\n', '# A\n\nx\n\ny\n')).toBe('A (+1 paragraph)')
    useHu()
    expect(reasonOf(item({ kind: 'skill' }))).toBe('Új tudást tanult')
    expect(stuckKindLabel('repeated_failures')).toBe('Ismétlődő hiba')
    expect(snoozeOptions(new Date(2026, 11, 8, 10).getTime()).map((o) => o.label)).toEqual(['Holnap 9-ig', 'Ma 18-ig', 'Amíg nincs új fejlemény'])
  })
})

describe("the app's own name comes from the identity", () => {
  it('the build shows its own name', () => {
    expect(hu.t('settings.sections.groups.app.label')).toBe(IDENTITY.productName)
    expect(en.t('settings.sections.general.intro')).toBe(`How ${IDENTITY.productName} behaves on this Mac.`)
  })
  it('no locale string names the engine', () => {
    // The one exception: the assistant that the user brings things over from.
    for (const i of [hu, en]) expect(JSON.stringify(i.getResourceBundle(i.language, 'translation')).replace('"source":{"hermes":"Hermes",', '')).not.toMatch(/hermes/i)
  })
})
