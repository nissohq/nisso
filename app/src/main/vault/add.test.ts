import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PtyLike, SpawnFn } from '../pty'
import { addVaultLogin, type VaultLoginInput } from './add'

const INPUT: VaultLoginInput = {
  label: 'GitHub',
  origin: 'https://github.com',
  identifierType: 'email',
  identifier: 'a@b.hu',
  password: 'S3cret-pw',
  otp: 'JBSWY3DPEHPK3PXP'
}

function fake() {
  let data: (d: string) => void = () => {}
  let exit: (e: { exitCode: number }) => void = () => {}
  const writes: string[] = []
  const kill = vi.fn()
  const pty: PtyLike = {
    onData: (cb) => { data = cb },
    onExit: (cb) => { exit = cb },
    write: (s) => { writes.push(s) },
    resize: () => {},
    kill
  }
  const spawn = vi.fn((() => pty) as SpawnFn)
  return { pty, kill, spawn, writes, emit: (s: string) => data(s), exit: (c = 0) => exit({ exitCode: c }) }
}

const PROMPTS = [
  "Label (e.g. 'GitHub work account'): ",
  'Site origin (e.g. https://github.com): ',
  'Identifier type (email/phone/username) [email]: ',
  'Email: ',
  'Password (hidden): ',
  'Authenticator key (optional, hidden; the 2FA "setup key" or otpauth:// link — Enter to skip): '
]

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('addVaultLogin', () => {
  it('answers the six prompts in order and resolves the handle', async () => {
    const f = fake()
    const p = addVaultLogin(INPUT, undefined, f.spawn)
    const answers = ['GitHub', 'https://github.com', 'email', 'a@b.hu', 'S3cret-pw', 'JBSWY3DPEHPK3PXP']
    for (let i = 0; i < 6; i++) {
      f.emit(PROMPTS[i])
      expect(f.writes).toHaveLength(i + 1)
      expect(f.writes[i]).toBe(`${answers[i]}\r`)
      // input() echoes the answer; the echo must not be taken for the next prompt
      if (i < 3) f.emit(`${answers[i]}\r\n`)
    }
    f.emit('\r\nStored. handle=vault_abc123 kind=login origin=https://github.com\r\n')
    await expect(p).resolves.toEqual({ handle: 'vault_abc123' })
  })

  it('is not confused by an echoed answer that looks like a prompt', async () => {
    const f = fake()
    const p = addVaultLogin({ ...INPUT, label: 'Site origin: ', otp: undefined }, undefined, f.spawn)
    f.emit(PROMPTS[0])
    f.emit('Site origin: \r\n')
    expect(f.writes).toHaveLength(1)
    f.emit(PROMPTS[1])
    expect(f.writes).toHaveLength(2)
    p.catch(() => {})
    f.exit(1)
  })

  it('ignores an Error: line that is only the echo of our answer, and a truncated handle', async () => {
    const f = fake()
    const p = addVaultLogin({ ...INPUT, label: 'Error: x' }, undefined, f.spawn)
    f.emit(PROMPTS[0])
    f.emit('Error: x\r\n')
    f.emit(PROMPTS[1])
    expect(f.writes).toHaveLength(2)
    for (let i = 2; i < 6; i++) f.emit(PROMPTS[i])
    f.emit('Stored. handle=vault_ab')
    f.emit('c123 kind=login\r\n')
    await expect(p).resolves.toEqual({ handle: 'vault_abc123' })
  })

  it('rejects with the engine error and kills the pty', async () => {
    const f = fake()
    const p = addVaultLogin(INPUT, undefined, f.spawn)
    p.catch(() => {})
    f.emit(PROMPTS[0])
    f.emit('Error: origin must include a scheme\r\n')
    await expect(p).rejects.toThrow('⟦vault.engineError⟧{"detail":"origin must include a scheme"}')
    expect(f.kill).toHaveBeenCalled()
  })

  it('times out after 15 s without a new prompt', async () => {
    const f = fake()
    const p = addVaultLogin(INPUT, undefined, f.spawn)
    p.catch(() => {})
    f.emit(PROMPTS[0])
    await vi.advanceTimersByTimeAsync(14_000)
    f.emit(PROMPTS[1])
    await vi.advanceTimersByTimeAsync(14_000)
    await vi.advanceTimersByTimeAsync(1_500)
    await expect(p).rejects.toThrow('⟦vault.timeout⟧{}')
    expect(f.kill).toHaveBeenCalled()
  })

  it('never passes the password in argv', () => {
    const f = fake()
    addVaultLogin(INPUT, undefined, f.spawn).catch(() => {})
    addVaultLogin(INPUT, 'nim', f.spawn).catch(() => {})
    const [, a1] = f.spawn.mock.calls[0] as unknown as [string, string[]]
    const [, a2] = f.spawn.mock.calls[1] as unknown as [string, string[]]
    expect(a1).toEqual(['-lc', 'hermes "$@"', 'hermes', 'vault', 'add', '--kind', 'login'])
    expect(a2).toEqual(['-lc', 'hermes "$@"', 'hermes', '-p', 'nim', 'vault', 'add', '--kind', 'login'])
    expect(JSON.stringify(f.spawn.mock.calls)).not.toContain('S3cret-pw')
  })

  it('rejects newlines in fields before spawning', async () => {
    const f = fake()
    await expect(addVaultLogin({ ...INPUT, label: 'a\rb' }, undefined, f.spawn)).rejects.toThrow('⟦vault.badChar⟧{}')
    expect(f.spawn).not.toHaveBeenCalled()
  })
})

describe('addVaultLogin engine command (coexistence)', () => {
  it('spawns the given engine command (the built-in engine’s own hermes), not zsh -lc hermes', () => {
    const f = fake()
    void addVaultLogin(INPUT, 'nim', f.spawn, () => ({ file: '/eng/bin/hermes', args: [], env: { HERMES_HOME: '/eng/home' }, cwd: '/eng/home' })).catch(() => undefined)
    expect(f.spawn).toHaveBeenCalledTimes(1)
    const [file, args, opts] = f.spawn.mock.calls[0] as unknown as [string, string[], { env: Record<string, string>; cwd: string }]
    expect(file).toBe('/eng/bin/hermes')
    expect(args).toEqual(['-p', 'nim', 'vault', 'add', '--kind', 'login'])
    expect(opts.env).toEqual({ HERMES_HOME: '/eng/home', NO_COLOR: '1' })
    expect(opts.cwd).toBe('/eng/home')
  })

  it('no engine command (built-in without a pack): cannotStart, nothing spawned', async () => {
    const f = fake()
    await expect(addVaultLogin(INPUT, undefined, f.spawn, () => null)).rejects.toThrow('⟦vault.cannotStart⟧{}')
    expect(f.spawn).not.toHaveBeenCalled()
  })
})
