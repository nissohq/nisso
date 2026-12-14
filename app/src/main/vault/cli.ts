import { execFile } from 'node:child_process'
import type { VaultEntry, VaultSource } from '../../shared/vault'
import { parseVaultLocked, parseVaultSources, parseVaultTable } from './parse'
import { tMain } from '../i18n'
import { currentEngine } from '../engine/current'
import type { Engine } from '../engine/types'
import { LocalizedError } from '../../shared/i18n/errors'

export type Runner = (args: string[], env?: Record<string, string>) => Promise<{ stdout: string; code: number }>

export const defaultRunner: Runner = (args, env) =>
  new Promise((resolve) => {
    execFile(
      '/bin/zsh',
      ['-lc', 'hermes "$@"', 'hermes', ...args],
      { env: { ...process.env, COLUMNS: '400', NO_COLOR: '1', ...env }, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0
        resolve({ stdout: String(stdout), code })
      }
    )
  })

/**
 * The `hermes` CLI of the app's current engine. Built-in: the engine's own binary with its own HERMES_HOME
 * (`engine.cli`), never the user's `hermes` on PATH, which would write into their ~/.hermes (another app's engine on
 * the same account). External: the user's `hermes` from the login shell, as before.
 */
export function engineRunner(engine: () => Pick<Engine, 'mode' | 'cli'> = currentEngine, external: Runner = defaultRunner): Runner {
  return async (args, env) => {
    const e = engine()
    if (e.mode !== 'builtin') return external(args, env)
    try {
      const r = await e.cli(args)
      return { stdout: r.stdout, code: r.code }
    } catch {
      return { stdout: '', code: 1 }
    }
  }
}

export const profileArgs = (profile?: string): string[] => (profile && profile !== 'default' ? ['-p', profile] : [])

/** The CLI prints `Error: …` and still exits 0 on a VaultError. */
function cliError(stdout: string): string | null {
  const m = /(?:^|\n)\s*Error:[ ]*([^\r\n]*)/.exec(stdout)
  return m ? tMain('errors.vault.engineError', { detail: m[1].trim() }) : null
}

export function createVaultCli(run: Runner = engineRunner()) {
  return {
    async list(profile?: string): Promise<VaultEntry[]> {
      const r = await run([...profileArgs(profile), 'vault', 'list'])
      if (r.code !== 0) throw new LocalizedError('vault.listFailed')
      const e = cliError(r.stdout)
      if (e) throw new Error(e)
      return parseVaultTable(r.stdout)
    },
    /** External managers that are enabled but locked (shown by `vault list`). */
    async locked(profile?: string): Promise<VaultSource[]> {
      const r = await run([...profileArgs(profile), 'vault', 'list'])
      return parseVaultLocked(r.stdout)
    },
    async sources(): Promise<VaultSource[]> {
      const r = await run(['vault', 'sources'])
      if (r.code !== 0) throw new LocalizedError('vault.managersFailed')
      return parseVaultSources(r.stdout)
    },
    async remove(handle: string, profile?: string): Promise<void> {
      if (!handle || handle.startsWith('-')) throw new LocalizedError('vault.noSuchKey')
      const r = await run([...profileArgs(profile), 'vault', 'rm', handle])
      if (r.stdout.includes('No vault item')) throw new LocalizedError('vault.noSuchKey')
      const e = cliError(r.stdout)
      if (e) throw new Error(e)
      if (r.code !== 0 || !r.stdout.includes('Removed')) throw new LocalizedError('vault.deleteFailed')
    }
  }
}
