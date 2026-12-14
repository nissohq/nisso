// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { adminErrorCode, adminErrorDetail, adminErrorText, withDetail } from './admin'

describe('admin error tags', () => {
  const remote = "Error invoking remote method 'nisso:adminSetMcpEnabled': AdminError: [plugin] The \"kanban\" server comes from a plugin."
  it('reads the code from a tagged message, also behind the IPC prefix', () => {
    expect(adminErrorCode(remote)).toBe('plugin')
    expect(adminErrorCode(new Error('[conflict] x'))).toBe('conflict')
    expect(adminErrorCode('[http] The engine returned an error (500).')).toBe('http')
    expect(adminErrorCode('sima error')).toBeNull()
    expect(adminErrorCode('[other] x')).toBeNull()
  })
  it('strips the IPC prefix and the tag for display', () => {
    expect(adminErrorText(remote)).toBe('The "kanban" server comes from a plugin.')
    expect(adminErrorText(new Error('[notfound] Not there.'))).toBe('Not there.')
    expect(adminErrorText('⟦ipc.missingProfile⟧{}')).toBe('Missing profile.')
  })
  it('keeps the server words of a refusal out of the text, for hover only', () => {
    const msg = `Error invoking remote method 'nisso:botGatewayStart': AdminError: [refused] ${withDetail('The engine refused it.', "Profile 'x' does not get a gateway")}`
    expect(adminErrorCode(msg)).toBe('refused')
    expect(adminErrorText(msg)).toBe('The engine refused it.')
    expect(adminErrorDetail(msg)).toBe("Profile 'x' does not get a gateway")
    expect(adminErrorDetail(new Error('[http] x'))).toBe('')
  })
  it('a raw transport error is Hungarian', () => {
    expect(adminErrorText("Error invoking remote method 'nisso:allowlistGet': EngineHttpError: Engine HTTP 404")).toBe('The engine returned an error (404).')
  })
})
