// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { AdminError } from '../admin/admin'
import { adminErrorText } from '../../shared/admin'
import { assertBotWritesAllowed, assertMockInDev, assertNotDefault, DEV_MOCK_ONLY } from './guard'
import { APP_NAMES } from '../../shared/coexist'

describe('bot write guard', () => {
  it('packaged: always allowed', () => {
    expect(() => assertBotWritesAllowed(true, {})).not.toThrow()
  })

  it('dev without NISSO_BASE_URL refuses with the fixed text', () => {
    for (const env of [{}, { [`${APP_NAMES.envPrefix}BASE_URL`]: '' }, { [`${APP_NAMES.envPrefix}BASE_URL`]: '  ' }]) {
      let e: unknown
      try {
        assertBotWritesAllowed(false, env)
      } catch (x) {
        e = x
      }
      expect(e).toBeInstanceOf(AdminError)
      expect((e as Error).message).toBe('[http] ⟦bots.devMockOnly⟧{}')
      expect(adminErrorText(e)).toBe('In developer mode, only against the mock server.')
    }
    expect(DEV_MOCK_ONLY).toBe('bots.devMockOnly')
    expect(() => assertBotWritesAllowed(false, { [`${APP_NAMES.envPrefix}BASE_URL`]: 'http://127.0.0.1:9803' })).not.toThrow()
  })

  it('dev: the server must say it is the mock', async () => {
    await expect(assertMockInDev(false, async () => 'mock-0.23.3')).resolves.toBeUndefined()
    await expect(assertMockInDev(false, async () => '0.23.3')).rejects.toThrow(DEV_MOCK_ONLY)
    await expect(assertMockInDev(false, async () => { throw new Error('down') })).rejects.toThrow(DEV_MOCK_ONLY)
    const probe = vi.fn(async () => '0.23.3')
    await expect(assertMockInDev(true, probe)).resolves.toBeUndefined()
    expect(probe).not.toHaveBeenCalled()
  })

  it('assertNotDefault refuses default and empty', () => {
    expect(() => assertNotDefault('default')).toThrow('[http] ⟦bots.defaultProtected⟧')
    expect(() => assertNotDefault(' ')).toThrow(AdminError)
    expect(() => assertNotDefault('sage')).not.toThrow()
  })
})
