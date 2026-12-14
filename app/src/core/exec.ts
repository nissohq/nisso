import { spawn } from 'node:child_process'
import type { CliResult } from '../main/engine/types'

export type { CliResult }

export interface ExecOptions {
  stdin?: string
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

/** Runs a program (no shell) and resolves with its exit code and output. Every external command is injected as this. */
export type Exec = (file: string, args: string[], o?: ExecOptions) => Promise<CliResult>

/** A command that could not be started (missing binary, no permission). */
const NOT_STARTED = 127
/** A command killed after `timeoutMs` (the `timeout(1)` convention). */
const TIMED_OUT = 124

/** The real `Exec` over `child_process.spawn` (no shell): never rejects, a spawn error is code 127. */
export function nodeExec(): Exec {
  return (file, args, o = {}) =>
    new Promise<CliResult>((done) => {
      let stdout = ''
      let stderr = ''
      let settled = false
      let timedOut = false
      const finish = (r: CliResult) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        done(r)
      }
      const child = spawn(file, args, { cwd: o.cwd, env: o.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'], shell: false })
      const timer = o.timeoutMs
        ? setTimeout(() => {
            timedOut = true
            child.kill('SIGKILL')
          }, o.timeoutMs)
        : null
      child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d))
      child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d))
      child.on('error', (e) => finish({ code: NOT_STARTED, stdout, stderr: stderr + (e instanceof Error ? e.message : String(e)) }))
      child.on('close', (code) => finish(timedOut ? { code: TIMED_OUT, stdout, stderr: `${stderr}timed out after ${o.timeoutMs} ms\n` } : { code: code ?? 1, stdout, stderr }))
      child.stdin.on('error', () => undefined) // the child may exit before reading its stdin
      child.stdin.end(o.stdin ?? '')
    })
}
