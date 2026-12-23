import { spawn } from 'node:child_process'
import type { SpawnFn } from '../main/pty'

const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`

/**
 * A terminal for the engine's own prompts (a login's hidden password) without a native module: util-linux's `script`,
 * which every Ubuntu has. The answers go through its input, never into an argument; nothing is written to a file.
 */
export const scriptPty: SpawnFn = (file, args, opts) => {
  const command = `stty cols ${opts.cols} rows ${opts.rows}; exec ${[file, ...args].map(quote).join(' ')}`
  const child = spawn('/usr/bin/script', ['-qfec', command, '/dev/null'], { cwd: opts.cwd, env: { ...opts.env, TERM: opts.name, SHELL: '/bin/sh' }, stdio: ['pipe', 'pipe', 'ignore'] })
  child.stdout.setEncoding('utf8')
  child.stdin.on('error', () => undefined)
  return {
    onData: (cb) => child.stdout.on('data', cb),
    onExit: (cb) => {
      let told = false
      const end = (exitCode: number) => {
        if (told) return
        told = true
        cb({ exitCode })
      }
      child.once('error', () => end(1))
      child.once('close', (code) => end(code ?? 1))
    },
    write: (data) => void child.stdin.write(data),
    resize: () => undefined,
    kill: () => void child.kill()
  }
}
