// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { APP_NAMES } from '../shared/coexist'
import { createI18n } from '../shared/i18n'
import { keptLines } from './bots/actions/DeleteBotDialog'

/** Copy that names the app's own resources in an engine home names this app's, never another's. */
const hu = createI18n('hu', { react: false })
const en = createI18n('en', { react: false })
const docs = (i = hu) => keptLines(null, (k, o) => i.t(k, o) as string)[0].d

describe('coexistence copy', () => {
  it('a namespaced build names only its own resources', () => {
    for (const i of [hu, en]) {
      expect(docs(i)).toContain(`~/Documents/${APP_NAMES.documentsFolder}`)
    }
  })
})
