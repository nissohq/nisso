import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { dirname, join } from 'node:path'
import { childEnv } from '../engine/env'
import { corePython, readPackManifest } from '../engine/pack-manifest'
import type { BuiltinLayout } from '../engine/paths'
import { readEngineState } from '../engine/state'

export type RunCli = (args: string[], stdin: string) => Promise<{ code: number; stdout: string }>

/** nisso_memory's CLI of the active core pack: its venv Python and the bundled plugin's `__main__.py`
 * (`python -I <dir>/nisso_memory/__main__.py …`), or null without an active core that declares the plugin. */
export function coreNissoCli(layout: BuiltinLayout, packDir?: string): { python: string; script: string } | null {
  const id = readEngineState(layout).core.active
  if (!id && !packDir) return null
  try {
    // The VPS runs its engine pack from a fixed dir (VPS_PATHS.enginePack), not from the runtime dir.
    const dir = id ? layout.runtime(id) : (packDir as string)
    const m = readPackManifest(dir)
    const python = corePython(dir, m)
    const rel = m.plugins?.nissoMemory
    if (!python || !rel) return null
    const script = join(dir, rel, '__main__.py')
    return fs.existsSync(script) ? { python, script } : null
  } catch {
    return null
  }
}

/** Whether the core's CLI knows `import --exact-duplicates`, which an import cannot do without. Read from its source, since
 * asking it takes a start of Python. Null: there is no such CLI, or it cannot be read. */
export function coreTakesImports(layout: BuiltinLayout): boolean | null {
  const cli = coreNissoCli(layout)
  if (!cli) return null
  try {
    return fs.readFileSync(join(dirname(cli.script), 'cli.py'), 'utf8').includes('--exact-duplicates')
  } catch {
    return null
  }
}

/** Runs the core's nisso_memory CLI in the engine's isolated child env (never the user's ~), content on stdin. */
/** The core pack has no nisso_memory CLI (an older pack, or none): callers may fall back, never silently. */
export class NissoCliMissing extends Error {
  constructor() {
    super('the engine core with nisso_memory is not installed')
  }
}

export function coreRunCli(layout: BuiltinLayout, timeoutMs = 30_000, o: { packDir?: string } = {}): RunCli {
  return (args, stdin) =>
    new Promise((resolve, reject) => {
      const cli = coreNissoCli(layout, o.packDir)
      if (!cli) return reject(new NissoCliMissing())
      const child = execFile(cli.python, ['-I', cli.script, ...args], { env: childEnv('engine', layout), timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout) => {
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0
        // Exit 1 with a JSON answer (a refused save) is an answer, not a crash.
        if (err && !stdout) return reject(err)
        resolve({ code, stdout: String(stdout) })
      })
      child.stdin?.end(stdin)
    })
}
