import { homedir } from 'node:os'
import { defaultSpawn, type PtyLike, type SpawnFn } from '../pty'
import type { VaultLoginInput } from '../../shared/vault'
import { profileArgs } from './cli'
import { LocalizedError } from '../../shared/i18n/errors'
import { currentEngine } from '../engine/current'

export type PtySpawn = SpawnFn

export type { VaultLoginInput }

const IDENTIFIER_TYPES = ['email', 'username', 'phone']
const PROMPT_TIMEOUT_MS = 15_000
const MAX_BUFFER = 16 * 1024
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g

// A real prompt is the *last* thing in the buffer and ends with ":" (+ optional space), so an
// echoed answer (which ends in a newline) can never be mistaken for the next prompt.
const end = (re: string): RegExp => new RegExp(`(?:^|[\\r\\n])[ ]*${re}[^\\r\\n]*:[ ]?$`)

/** Never log, store or echo the buffer or the answers: they may carry the password. */
/** The engine's interactive `hermes`: the built-in engine's own binary and HERMES_HOME, else the user's `hermes` from
 * the login shell. Null: the built-in engine has no active pack yet. */
export type VaultCommand = () => { file: string; args: string[]; env: Record<string, string>; cwd: string } | null

export const engineVaultCommand: VaultCommand = () => {
  const e = currentEngine()
  if (e.mode === 'builtin') {
    const c = e.cliCommand?.() ?? null
    return c ? { file: c.file, args: [], env: c.env, cwd: c.cwd } : null
  }
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v
  return { file: '/bin/zsh', args: ['-lc', 'hermes "$@"', 'hermes'], env, cwd: homedir() }
}

export function addVaultLogin(
  input: VaultLoginInput,
  profile: string | undefined,
  spawn: PtySpawn = defaultSpawn(),
  command: VaultCommand = engineVaultCommand
): Promise<{ handle: string }> {
  const fields = [input.label, input.origin, input.identifier, input.password, input.otp ?? '']
  if (fields.some((f) => /[\r\n]/.test(f))) return Promise.reject(new LocalizedError('vault.badChar'))
  if (!IDENTIFIER_TYPES.includes(input.identifierType)) return Promise.reject(new LocalizedError('vault.unknownIdType'))
  if (!input.label.trim() || !input.origin.trim() || !input.identifier.trim() || !input.password) {
    return Promise.reject(new LocalizedError('vault.missingField'))
  }
  const idPrompt = input.identifierType[0].toUpperCase() + input.identifierType.slice(1)
  const steps: Array<{ prompt: RegExp; answer: string }> = [
    { prompt: end('Label'), answer: input.label },
    { prompt: end('Site origin'), answer: input.origin },
    { prompt: end('Identifier type'), answer: input.identifierType },
    { prompt: end(idPrompt), answer: input.identifier },
    { prompt: end('Password \\(hidden\\)'), answer: input.password },
    { prompt: end('Authenticator key'), answer: input.otp ?? '' }
  ]

  return new Promise((resolve, reject) => {
    let pty: PtyLike
    let step = 0
    let buf = ''
    let timer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    let echo = ''

    const finish = (err: Error | null, handle?: string): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      buf = ''
      try { pty.kill() } catch { /* already gone */ }
      if (err) reject(err)
      else resolve({ handle: handle as string })
    }
    const arm = (): void => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => finish(new LocalizedError('vault.timeout')), PROMPT_TIMEOUT_MS)
    }

    try {
      const cmd = command()
      if (!cmd) throw new Error('no engine command')
      const env = { ...cmd.env, NO_COLOR: '1' }
      pty = spawn(cmd.file, [...cmd.args, ...profileArgs(profile), 'vault', 'add', '--kind', 'login'], {
        name: 'xterm-256color', cols: 400, rows: 30, cwd: cmd.cwd, env
      })
    } catch {
      reject(new LocalizedError('vault.cannotStart'))
      return
    }
    arm()

    pty.onData((d) => {
      if (settled) return
      // Only output after our last write is considered (buf is reset on every write).
      buf = (buf + d).replace(ANSI, '').slice(-MAX_BUFFER)
      // Visible prompts echo our answer back: drop that echo so it is never read as output.
      if (echo) {
        if (buf.startsWith(echo)) { buf = buf.slice(echo.length); echo = '' }
        else if (echo.startsWith(buf)) return
        else echo = ''
      }
      const err = /(?:^|[\r\n])[ ]*Error:[ ]*([^\r\n]*)[\r\n]/.exec(buf)
      if (err) return finish(new LocalizedError('vault.engineError', { detail: err[1].trim() }))
      if (step >= steps.length) {
        const ok = /Stored\.\s+handle=([A-Za-z0-9_]+)\s/.exec(buf)
        if (ok) finish(null, ok[1])
        return
      }
      if (steps[step].prompt.test(buf)) {
        const answer = steps[step].answer
        echo = step < 4 ? answer : '' // the identifier-type..identifier prompts use plain input(); password/OTP are hidden
        step += 1
        buf = ''
        arm()
        pty.write(`${answer}\r`)
      }
    })
    pty.onExit(() => {
      if (!settled) finish(new LocalizedError('vault.exited'))
    })
  })
}
