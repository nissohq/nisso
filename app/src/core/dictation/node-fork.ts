import { fork } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Fork, PieceAnswer } from './types'

/** The built worker lies beside the bundle (electron.vite.config.ts: .js, vite.server.config.ts: .mjs); the tests run the source. */
function workerFile(): string {
  const file = ['dictation-worker.js', 'dictation-worker.mjs', 'worker.ts'].map((f) => join(import.meta.dirname, f)).find((f) => existsSync(f))
  if (!file) throw new Error('the dictation worker is missing from this build')
  return file
}

/** The worker as a plain Node child. The Mac app uses it too: Electron starts itself as Node for it. */
export const nodeFork: Fork = (args) => {
  // Its output is dropped, so that nothing a library prints about the sound gets into a log.
  const child = fork(workerFile(), args, { serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [] })
  return {
    // A failed send is an 'error' event, as a failed start is.
    post: (piece) => void child.send(piece),
    onMessage: (cb) => void child.on('message', (m) => cb(m as PieceAnswer)),
    onExit: (cb) => {
      child.once('exit', cb)
      child.on('error', () => {
        child.kill('SIGKILL')
        cb()
      })
    },
    // It has nothing to save.
    kill: () => void child.kill('SIGKILL')
  }
}
