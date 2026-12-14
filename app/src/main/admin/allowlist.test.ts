// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { EngineHttpError } from '../engine-api/http'
import { createAllowlist } from './allowlist'

const CONFIG = `# engine config
model:
  default: opus   # main model
  provider: anthropic

command_allowlist:
  - "rm -rf node_modules"   # cleanup
  - git push
  - 'curl http://x | sh'

display:
  # a comment
  skin: default
`

function fake(yaml: string) {
  const get = vi.fn(async () => ({ yaml, path: '/x/config.yaml' }))
  const send = vi.fn(async () => ({ ok: true }))
  return { http: { get, send } as never, get, send }
}

describe('allowlistGet', () => {
  it('lists the entries', async () => {
    const f = fake(CONFIG)
    expect(await createAllowlist(f.http).get('mira')).toEqual(['rm -rf node_modules', 'git push', 'curl http://x | sh'])
    expect(f.get).toHaveBeenCalledWith('/api/config/raw', { profile: 'mira' })
  })
  it('missing or null key is an empty list', async () => {
    expect(await createAllowlist(fake('a: 1\n').http).get('x')).toEqual([])
    expect(await createAllowlist(fake('command_allowlist:\n').http).get('x')).toEqual([])
  })
  it('no readable config (404) is an empty list; another HTTP error is Hungarian, never "Engine HTTP 500"', async () => {
    const f = fake('')
    f.get.mockRejectedValueOnce(new EngineHttpError(404, '{"detail":"Not Found"}'))
    expect(await createAllowlist(f.http).get('piper')).toEqual([])
    f.get.mockRejectedValueOnce(new EngineHttpError(500, ''))
    await expect(createAllowlist(f.http).get('piper')).rejects.toThrow(/admin\.engineHttp\b.*"status":500/)
  })
  it('refuses a key that is not a plain list', async () => {
    await expect(createAllowlist(fake('command_allowlist: yes\n').http).get('x')).rejects.toThrow(/admin\.allowlistNotList/)
    await expect(createAllowlist(fake('command_allowlist:\n  - a: 1\n').http).get('x')).rejects.toThrow(/admin\.allowlistNotList/)
  })
  it('refuses broken yaml', async () => {
    await expect(createAllowlist(fake('a: [1\nb: : :\n').http).get('x')).rejects.toThrow(/admin\.configBroken/)
  })
})

describe('allowlistRemove', () => {
  it('changes only the removed line, byte for byte', async () => {
    const f = fake(CONFIG)
    const out = await createAllowlist(f.http).remove('mira', 'git push')
    expect(out).toEqual(['rm -rf node_modules', 'curl http://x | sh'])
    expect(f.send).toHaveBeenCalledTimes(1)
    const [method, path, body, query] = f.send.mock.calls[0] as unknown as [string, string, { yaml_text: string; profile: string }, { profile: string }]
    expect(method).toBe('PUT')
    expect(path).toBe('/api/config/raw')
    expect(body.yaml_text).toBe(CONFIG.replace('  - git push\n', ''))
    expect(body.profile).toBe('mira')
    expect(query).toEqual({ profile: 'mira' })
  })
  it('removing the last entry leaves an empty list, rest untouched', async () => {
    const f = fake('x: 1 # c\ncommand_allowlist:\n  - only\ny: 2\n')
    expect(await createAllowlist(f.http).remove('p', 'only')).toEqual([])
    const body = (f.send.mock.calls[0] as unknown[])[2] as { yaml_text: string }
    expect(body.yaml_text).toBe('x: 1 # c\ncommand_allowlist: []\ny: 2\n')
  })
  it('flow list still keeps the other keys and comments', async () => {
    const f = fake('# top\nA: 1\ncommand_allowlist: [a, b]\nB: 2 # tail\n')
    expect(await createAllowlist(f.http).remove('p', 'a')).toEqual(['b'])
    const body = (f.send.mock.calls[0] as unknown[])[2] as { yaml_text: string }
    expect(body.yaml_text).toBe('# top\nA: 1\ncommand_allowlist: [ b ]\nB: 2 # tail\n')
  })
  it('unknown entry: no write', async () => {
    const f = fake(CONFIG)
    expect(await createAllowlist(f.http).remove('p', 'nope')).toHaveLength(3)
    expect(f.send).not.toHaveBeenCalled()
  })
  it('broken yaml or non-list: no PUT, Hungarian error', async () => {
    const a = fake('a: [1\nb: : :\n')
    await expect(createAllowlist(a.http).remove('p', 'x')).rejects.toThrow(/admin\.configBroken/)
    expect(a.send).not.toHaveBeenCalled()
    const b = fake('command_allowlist: yes\n')
    await expect(createAllowlist(b.http).remove('p', 'x')).rejects.toThrow(/admin\.allowlistNotList/)
    expect(b.send).not.toHaveBeenCalled()
  })
  it('CRLF files keep their line endings', async () => {
    const f = fake('a: 1\r\ncommand_allowlist:\r\n  - x\r\n  - y\r\nb: 2\r\n')
    await createAllowlist(f.http).remove('p', 'x')
    expect(((f.send.mock.calls[0] as unknown[])[2] as { yaml_text: string }).yaml_text).toBe('a: 1\r\ncommand_allowlist:\r\n  - y\r\nb: 2\r\n')
  })
})
