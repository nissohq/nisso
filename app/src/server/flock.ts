import { spawn } from 'node:child_process'
import { join } from 'node:path'
import type { CronLock } from '../core/sync/cron-back-hold'

/**
 * The engine's cron lock for one bot, from Node: util-linux `flock` on `<cron dir>/.jobs.lock`, the file the engine's
 * own `_jobs_lock` flocks (so the engine's serve, writing a pause, cannot interleave). flock holds it while its shell
 * reads stdin: `fn` runs once flock says it holds it, and closing stdin lets it go. Waits `waitSec` at most, then fails.
 */
export function flockLock<T>(cronDir: string, fn: () => T | Promise<T>, waitSec: number, o: { path?: string } = {}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const env = o.path ? { ...process.env, PATH: o.path } : process.env
    const child = spawn('flock', ['-w', String(Math.max(1, Math.floor(waitSec))), join(cronDir, '.jobs.lock'), 'sh', '-c', 'echo locked; read _'], { stdio: ['pipe', 'pipe', 'ignore'], env })
    let held = false
    child.on('error', (e) => !held && reject(e))
    child.on('exit', (code) => !held && reject(new Error(`flock ended (${code}) before it held the lock`)))
    child.stdout.once('data', () => {
      held = true
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => child.stdin.end())
    })
  })
}

export const cronFlock: CronLock = (dir, fn, waitSec) => flockLock(dir, fn, waitSec)
