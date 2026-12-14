import { chmodSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

export interface PtyLike {
  onData(cb: (data: string) => void): unknown
  onExit(cb: (e: { exitCode: number }) => void): unknown
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
}
export type SpawnFn = (
  file: string,
  args: string[],
  opts: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }
) => PtyLike

/** pnpm/electron-builder can drop the exec bit of node-pty's spawn-helper -> `posix_spawnp failed`. */
function ensureHelperExecutable(req: NodeRequire): void {
  try {
    const root = dirname(req.resolve('node-pty/package.json')).replace('app.asar', 'app.asar.unpacked')
    for (const rel of [`prebuilds/${process.platform}-${process.arch}/spawn-helper`, 'build/Release/spawn-helper']) {
      const f = join(root, rel)
      if (existsSync(f)) chmodSync(f, 0o755)
      else if (rel.startsWith('prebuilds')) console.warn('[terminals] spawn-helper not found:', f)
    }
  } catch (e) {
    console.warn('[terminals] spawn-helper chmod failed:', e)
  }
}

/** Real node-pty, loaded lazily so tests and typecheck never need the native binary. */
export function defaultSpawn(): SpawnFn {
  let pty: { spawn: SpawnFn } | null = null
  return (file, args, opts) => {
    if (!pty) {
      const req = createRequire(import.meta.url)
      ensureHelperExecutable(req)
      pty = req('node-pty') as { spawn: SpawnFn }
    }
    return pty.spawn(file, args, opts)
  }
}
