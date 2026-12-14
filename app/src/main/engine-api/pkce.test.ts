// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { createPkce } from './pkce'

describe('createPkce', () => {
  it('challenge is base64url(sha256(verifier))', () => {
    const { verifier, challenge } = createPkce()
    expect(challenge).toBe(createHash('sha256').update(verifier).digest('base64url'))
  })
  it('verifier is 43 chars base64url, state is 32 chars base64url', () => {
    const { verifier, state } = createPkce()
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(state).toMatch(/^[A-Za-z0-9_-]{32}$/)
  })
  it('two calls differ', () => {
    const a = createPkce()
    const b = createPkce()
    expect(a.verifier).not.toBe(b.verifier)
    expect(a.state).not.toBe(b.state)
  })
})
