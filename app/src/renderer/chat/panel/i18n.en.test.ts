import type { BrowserState } from '../../../shared/browser'
import { createI18n } from '../../../shared/i18n'
import { setErrorTranslator, type ErrorT } from '../../../shared/i18n/errors'
import { statusBar, waitsFor } from './browser/model'
import { placeHint, placeTitle } from './screen/places'
import { approvalTitle, describeStep } from './screen/steps'

// The suite runs in Hungarian; this file reads the browser and screen helpers under English.
const en = createI18n('en', { react: false })
const t: ErrorT = (k, o) => en.t(k, o) as string

beforeAll(() => setErrorTranslator(t))
afterAll(() => {
  setErrorTranslator(null)
  createI18n('hu')
})

test('browser status bar and countdown read in English', () => {
  const base: BrowserState = { profile: 'sage', enabled: true, tabs: [], control: 'bot' } as unknown as BrowserState
  expect(statusBar({ ...base, control: 'user-implicit' } as BrowserState, 'Nisso').pill).toBe("You're driving")
  expect(statusBar(base, 'Nisso').text).toBe("Nisso's browser")
  expect(waitsFor(28 * 60_000, 0)).toBe('waits 28 more minutes')
})

test('screen steps and places read in English', () => {
  expect(describeStep('click', { element: 12 }, 'done')).toBe('Clicked: element #12')
  expect(approvalTitle('type', { text: 'hello' })).toBe('The bot would type: hello')
  expect(placeTitle('local')).toBe('This Mac')
  expect(placeHint('browser')).toBe('Websites only')
})
