import { getI18n } from 'react-i18next'
import { setErrorTranslator } from '../shared/i18n/errors'

/** The tests run in English (`test-setup.ts`). A test file about Hungarian wording (dates, suffixes, word order) calls
 * this once at its top: the same instance switches to the optional Hungarian UI language. */
export function inHungarian(): void {
  const i18n = getI18n()
  void i18n.changeLanguage('hu')
  setErrorTranslator((k, o) => i18n.t(k, o) as string)
}
