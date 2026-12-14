import { describe, expect, it, vi } from 'vitest'
import { createVaultCli } from './cli'

describe('createVaultCli', () => {
  it('remove calls hermes -p nim vault rm <handle> and throws "No such key" for "No vault item"', async () => {
    const run = vi.fn().mockResolvedValue({ stdout: "No vault item with handle 'vault_x'\n", code: 0 })
    await expect(createVaultCli(run).remove('vault_x', 'nim')).rejects.toThrow('⟦vault.noSuchKey⟧{}')
    expect(run).toHaveBeenCalledWith(['-p', 'nim', 'vault', 'rm', 'vault_x'])
  })

  it('remove succeeds on "Removed", default profile gets no prefix', async () => {
    const run = vi.fn().mockResolvedValue({ stdout: 'Removed vault_x\n', code: 0 })
    await createVaultCli(run).remove('vault_x', 'default')
    expect(run).toHaveBeenCalledWith(['vault', 'rm', 'vault_x'])
  })

  it('list parses and passes the profile', async () => {
    const run = vi.fn().mockResolvedValue({ stdout: 'Vault is empty.', code: 0 })
    expect(await createVaultCli(run).list('nim')).toEqual([])
    expect(run).toHaveBeenCalledWith(['-p', 'nim', 'vault', 'list'])
  })

  it('sources runs vault sources', async () => {
    const run = vi.fn().mockResolvedValue({ stdout: '  Bitwarden  not installed\n', code: 0 })
    expect(await createVaultCli(run).sources()).toEqual([{ name: 'Bitwarden', status: 'not installed' }])
    expect(run).toHaveBeenCalledWith(['vault', 'sources'])
  })

  it('throws on non-zero exit', async () => {
    const run = vi.fn().mockResolvedValue({ stdout: '', code: 1 })
    await expect(createVaultCli(run).list()).rejects.toThrow()
  })

  it('list throws when the CLI prints Error: with exit 0', async () => {
    const run = vi.fn().mockResolvedValue({ stdout: 'Error: cannot read the vault key\n', code: 0 })
    await expect(createVaultCli(run).list()).rejects.toThrow('The engine returned an error: cannot read the vault key')
  })

  it('remove throws on Error: and when there is no "Removed"', async () => {
    const e = vi.fn().mockResolvedValue({ stdout: 'Error: locked\n', code: 0 })
    await expect(createVaultCli(e).remove('vault_x')).rejects.toThrow('The engine returned an error: locked')
    const n = vi.fn().mockResolvedValue({ stdout: '', code: 0 })
    await expect(createVaultCli(n).remove('vault_x')).rejects.toThrow()
  })

  it('locked surfaces enabled-but-locked managers', async () => {
    const run = vi.fn().mockResolvedValue({ stdout: 'Vault is empty.\nBitwarden is enabled but locked — the agent will ask.\n', code: 0 })
    expect(await createVaultCli(run).locked()).toEqual([{ name: 'Bitwarden', status: 'zárolva' }])
  })
})

describe('engineRunner (coexistence: the built-in engine never runs the user’s hermes)', () => {
  it('built-in: runs the engine’s own cli, never the PATH runner', async () => {
    const { engineRunner } = await import('./cli')
    const external = vi.fn()
    const cli = vi.fn().mockResolvedValue({ code: 0, stdout: 'ok\n', stderr: '' })
    const r = await engineRunner(() => ({ mode: 'builtin', cli }), external)(['config', 'set', 'a', 'b'])
    expect(r).toEqual({ code: 0, stdout: 'ok\n' })
    expect(cli).toHaveBeenCalledWith(['config', 'set', 'a', 'b'])
    expect(external).not.toHaveBeenCalled()
  })

  it('built-in without an active pack: a failed result, still no PATH runner', async () => {
    const { engineRunner } = await import('./cli')
    const external = vi.fn()
    const cli = vi.fn().mockRejectedValue(new Error('no pack'))
    expect(await engineRunner(() => ({ mode: 'builtin', cli }), external)(['vault', 'list'])).toEqual({ code: 1, stdout: '' })
    expect(external).not.toHaveBeenCalled()
  })

  it('external: the user’s hermes from the login shell, as before', async () => {
    const { engineRunner } = await import('./cli')
    const external = vi.fn().mockResolvedValue({ code: 0, stdout: 'x' })
    const cli = vi.fn()
    expect(await engineRunner(() => ({ mode: 'external', cli }), external)(['vault', 'list'])).toEqual({ code: 0, stdout: 'x' })
    expect(cli).not.toHaveBeenCalled()
  })
})
