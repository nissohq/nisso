// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { DEV_CSP, STRICT_CSP } from './csp'

const directive = (csp: string, name: string) =>
  csp.split(';').map((d) => d.trim()).find((d) => d.startsWith(`${name} `))

describe('CSP', () => {
  it('frames only local pages, in prod and in dev', () => {
    for (const csp of [STRICT_CSP, DEV_CSP]) {
      expect(directive(csp, 'frame-src')).toBe('frame-src http://localhost:* http://127.0.0.1:* https://localhost:*')
    }
  })
  it('prod keeps scripts to self only', () => {
    expect(directive(STRICT_CSP, 'script-src')).toBe("script-src 'self'")
    expect(directive(STRICT_CSP, 'default-src')).toBe("default-src 'self'")
  })
})
