// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { APP_NAMES } from '../../shared/coexist'
import { docPathDescription } from './doc-tools'

describe('doc tools description (coexistence)', () => {
  it('the example path is the identity’s own documents folder', () => {
    expect(docPathDescription()).toContain(`~/Documents/${APP_NAMES.documentsFolder}/`)
  })
})
