import { afterEach } from 'vitest'
import { createI18n } from '../../shared/i18n'
import { setErrorTranslator } from '../../shared/i18n/errors'
import { errorText } from './errorText'

afterEach(() => setErrorTranslator(null))

test('strips the Electron remote-method prefix', () => {
  expect(errorText(new Error("Error invoking remote method 'nisso:approve': Error: Engine error (409): refused"))).toBe(
    'Engine error (409): refused'
  )
  expect(errorText(new Error("Error invoking remote method 'nisso:restartServer': Error: Command failed: launchctl"))).toBe(
    'Command failed: launchctl'
  )
})

test('keeps plain messages and non-errors', () => {
  expect(errorText(new Error('state mismatch'))).toBe('state mismatch')
  expect(errorText('x')).toBe('x')
  expect(errorText(new Error("Error invoking remote method 'a': TypeError: bad"))).toBe('bad')
})

test('translates a coded main-process error into the UI language', () => {
  const coded = new Error("Error invoking remote method 'nisso:x': Error: ⟦docs.crossDevice⟧{}")
  expect(errorText(coded)).toBe('I cannot move it to another disk.')
  const en = createI18n('en', { react: false })
  setErrorTranslator((k, o) => en.t(k, o) as string)
  expect(errorText(coded)).toBe('I cannot move it to another disk.')
})
