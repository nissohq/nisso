import { describe, expect, it, vi } from 'vitest'
import type { VaultEntry, VaultLoginInput, VaultSource } from '../../shared/vault'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createVaultService, listProfiles } from './service'

const e = (handle: string, over: Partial<VaultEntry> = {}): VaultEntry => ({
  handle, source: 'engine vault', kind: 'login', label: 'GitHub', identifier: 'a@b.hu', origin: 'https://github.com', ...over
})
const ID = 'https://github.com|a@b.hu|GitHub'

function setup(data: Record<string, VaultEntry[] | Error>, sources: VaultSource[] = [], locked: VaultSource[] | Error = []) {
  const cli = {
    list: vi.fn(async (p?: string) => { const v = data[p ?? 'default']; if (v instanceof Error) throw v; return v ?? [] }),
    sources: vi.fn(async () => sources),
    locked: vi.fn(async () => { if (locked instanceof Error) throw locked; return locked }),
    remove: vi.fn(async (_h: string, _p?: string) => {})
  }
  const add = vi.fn(async (_i: VaultLoginInput, _p: string) => ({ handle: 'new' }))
  const svc = createVaultService(cli, add, () => ['default', 'nim', 'zed'])
  return { cli, add, svc }
}

describe('vault service', () => {
  it('overview merges the same key from default and nim into one VaultKey', async () => {
    const { svc } = setup({ default: [e('h1')], nim: [e('h2')], zed: [] })
    const o = await svc.overview()
    expect(o.keys).toHaveLength(1)
    expect(o.keys[0]).toMatchObject({ id: ID, profiles: ['default', 'nim'], handles: { default: ['h1'], nim: ['h2'] } })
  })

  it('overview skips a profile whose list fails', async () => {
    const { svc } = setup({ default: [e('h1')], nim: new Error('x'), zed: [] })
    expect((await svc.overview()).keys[0].profiles).toEqual(['default'])
  })

  it('external sources are read-only and locked managers are merged', async () => {
    const { svc } = setup({ default: [e('x', { source: '1Password' })] }, [{ name: 'Bitwarden', status: 'ok' }], [{ name: 'Bitwarden', status: 'zárolva' }])
    const o = await svc.overview()
    expect(o.keys[0].profiles).toEqual([])
    expect(o.sources).toEqual([{ name: 'Bitwarden', status: 'zárolva' }])
  })

  it('overview reads the profiles in parallel, not one CLI call after another (regression: ~20 s empty Vault tab)', async () => {
    // Each `hermes -p X vault list` is a login-shell spawn (~1.3 s); 16 profiles in series left the list empty for ~20 s.
    let inFlight = 0
    let peak = 0
    const release: (() => void)[] = []
    const cli = {
      list: vi.fn(async (p?: string) => {
        inFlight++
        peak = Math.max(peak, inFlight)
        await new Promise<void>((r) => release.push(r))
        inFlight--
        return p === 'default' ? [e('h1')] : p === 'zed' ? [e('h3')] : []
      }),
      sources: vi.fn(async () => []),
      locked: vi.fn(async () => []),
      remove: vi.fn(async () => {})
    }
    const svc = createVaultService(cli, vi.fn(), () => ['default', 'nim', 'zed'])
    const pending = svc.overview()
    await vi.waitFor(() => expect(release).toHaveLength(3))
    release.forEach((r) => r())
    const o = await pending
    expect(peak).toBe(3)
    expect(o.keys[0].profiles).toEqual(['default', 'zed'])
  })

  it('a failing locked() does not fail overview', async () => {
    const { svc } = setup({ default: [] }, [{ name: 'B', status: 'ok' }], new Error('boom'))
    expect((await svc.overview()).sources).toEqual([{ name: 'B', status: 'ok' }])
  })

  it('setAccess on adds for that profile with the password', async () => {
    const { svc, add } = setup({ default: [e('h1')] })
    await svc.setAccess(ID, 'nim', true, 'pw', 'otp')
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ label: 'GitHub', origin: 'https://github.com', identifier: 'a@b.hu', identifierType: 'email', password: 'pw', otp: 'otp' }), 'nim')
  })

  it('setAccess on without password rejects', async () => {
    const { svc } = setup({ default: [e('h1')] })
    await expect(svc.setAccess(ID, 'nim', true, undefined, null)).rejects.toThrow('⟦vault.needPassword⟧{}')
  })

  it('setAccess off removes that handle; refuses default', async () => {
    const { svc, cli } = setup({ default: [e('h1')], nim: [e('h2')] })
    await svc.setAccess(ID, 'nim', false)
    expect(cli.remove).toHaveBeenCalledWith('h2', 'nim')
    await expect(svc.setAccess(ID, 'default', false)).rejects.toThrow('⟦vault.mainAlways⟧{}')
  })

  it('changePassword adds then removes in every profile, default first', async () => {
    const { svc, cli, add } = setup({ default: [e('h1')], nim: [e('h2')] })
    const order: string[] = []
    cli.remove.mockImplementation(async (_h: string, p?: string) => { order.push(`rm:${p}`) })
    add.mockImplementation(async (_i, p) => { order.push(`add:${p}`); return { handle: 'n' } })
    await svc.changePassword(ID, 'new', null)
    expect(order).toEqual(['add:default', 'rm:default', 'add:nim', 'rm:nim'])
    expect(add.mock.calls[0][0].password).toBe('new')
  })

  it('addKey adds to default plus selected profiles', async () => {
    const { svc, add } = setup({})
    const input = { label: 'L', origin: 'https://x.hu', identifierType: 'email' as const, identifier: 'a@b.hu', password: 'p' }
    await svc.addKey(input, ['nim', 'default'])
    expect(add.mock.calls.map((c) => c[1])).toEqual(['default', 'nim'])
  })

  it('refuses edits of external keys', async () => {
    const { svc } = setup({ default: [e('x', { source: '1Password' })] })
    await expect(svc.changePassword(ID, 'p', null)).rejects.toThrow()
  })

  it('setAccess on requires an explicit otp (undefined rejects, null allowed)', async () => {
    const { svc, add } = setup({ default: [e('h1')] })
    await expect(svc.setAccess(ID, 'nim', true, 'pw')).rejects.toThrow('⟦vault.needOtp⟧{}')
    await svc.setAccess(ID, 'nim', true, 'pw', null)
    expect(add.mock.calls[0][0].otp).toBeUndefined()
  })

  it('changePassword requires an explicit otp', async () => {
    const { svc } = setup({ default: [e('h1')] })
    await expect(svc.changePassword(ID, 'n', undefined as unknown as null)).rejects.toThrow('⟦vault.needOtp⟧{}')
  })

  it('changePassword adds first; a failure stops and leaves the rest untouched', async () => {
    const { svc, cli, add } = setup({ default: [e('h1')], nim: [e('h2')], zed: [e('h3')] })
    add.mockImplementation(async (_i, p) => { if (p === 'nim') throw new Error('does not work'); return { handle: 'n' } })
    const err = await svc.changePassword(ID, 'new', null).catch((x: Error) => x)
    expect((err as Error).message).toBe('⟦vault.rotateAbortedRest⟧{"done":"default","profile":"nim","reason":"does not work","rest":"zed"}')
    expect(cli.remove.mock.calls).toEqual([['h1', 'default']])
    expect(add.mock.calls.map((c) => c[1])).toEqual(['default', 'nim'])
  })

  it('same triple in engine vault and 1Password gives two keys; own one is editable', async () => {
    const { svc } = setup({ default: [e('h1'), e('x', { source: '1Password' })] })
    const keys = (await svc.overview()).keys
    expect(keys.map((k) => k.id).sort()).toEqual([ID, `1Password:${ID}`].sort())
    expect(keys.find((k) => k.id === ID)?.profiles).toEqual(['default'])
    expect(keys.find((k) => k.id !== ID)?.profiles).toEqual([])
  })

  it('keeps duplicate own handles and removes every copy', async () => {
    const { svc, cli } = setup({ default: [e('h1'), e('h1b')], nim: [e('h2'), e('h2b')] })
    expect((await svc.overview()).keys[0].handles.default).toEqual(['h1', 'h1b'])
    await svc.setAccess(ID, 'nim', false)
    expect(cli.remove.mock.calls).toEqual([['h2', 'nim'], ['h2b', 'nim']])
    cli.remove.mockClear()
    await svc.removeKey(ID)
    expect(cli.remove).toHaveBeenCalledTimes(4)
  })
})

describe('listProfiles', () => {
  it('skips dot-names, follows symlinks, default first, missing root gives default', () => {
    const root = mkdtempSync(join(tmpdir(), 'prof-'))
    const target = mkdtempSync(join(tmpdir(), 'target-'))
    mkdirSync(join(root, 'nim')); mkdirSync(join(root, '.deleted')); mkdirSync(join(root, '.hidden'))
    writeFileSync(join(root, 'file.txt'), '')
    symlinkSync(target, join(root, 'linked'))
    expect(listProfiles(root)).toEqual(['default', 'linked', 'nim'])
    expect(listProfiles(join(root, 'nope'))).toEqual(['default'])
  })
})

describe('listProfiles and shares', () => {
  it('hides a share, keeps a bot called share-anna', () => {
    const root = mkdtempSync(join(tmpdir(), 'prof-'))
    for (const n of ['kira', 'share-anna', 'share-0123456789abcdef']) mkdirSync(join(root, n))
    expect(listProfiles(root)).toEqual(['default', 'kira', 'share-anna'])
  })
})
