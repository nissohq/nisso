import fs from 'node:fs'
import os from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { LocalizedError } from '../../shared/i18n/errors'

/** The user's own engine home: an absolute `HERMES_HOME`, else `~/.hermes`. The only `.hermes` literal outside files/sensitive.ts. */
export function realEngineHome(home: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const h = env.HERMES_HOME
  return h && isAbsolute(h) ? h : join(home, '.hermes')
}

/** The user's own Hindsight pg0 data dir. */
export function realPg0Dir(home: string = os.homedir()): string {
  return join(home, '.pg0')
}

export function realLaunchAgentsDir(home: string = os.homedir()): string {
  return join(home, 'Library', 'LaunchAgents')
}

/** Where the built-in engine lives, all under `<userData>/engine`. */
export interface BuiltinLayout {
  root: string
  runtimeDir: string
  runtime(packId: string): string
  home: string
  hindsightPg0: string
  hindsightHome: string
  hindsightEnv: string
  logs: string
  stateFile: string
  downloadDir: string
  backups: string
  /** Copies of `home` taken before a pack switch (restored on rollback). */
  snapshots: string
  /** Staging of the import from another assistant: one folder per run, and the helper's work folders. Owner-only. */
  importDir: string
  binDir: string
  /** HOME of the one-off profile lifecycle CLI children (create/rename/delete): their `~/.local/bin` wrappers land
   * here, never in the user's own (fix wave C1). */
  homeShim: string
  /** CLAUDE_CONFIG_DIR of every engine child: an empty dir, so Claude Code's credentials file is never read (I1). */
  claudeConfigDir: string
  /** HERMES_MANAGED_DIR of every engine child: the managed scope that pins auth.adopt_external_logins: false for every
   * profile, also one the agent creates later (re-review of I1). */
  managedDir: string
}

export function builtinLayout(userData: string): BuiltinLayout {
  const root = join(userData, 'engine')
  const runtimeDir = join(root, 'runtime')
  return {
    root,
    runtimeDir,
    runtime: (packId) => join(runtimeDir, packId),
    home: join(root, 'home'),
    hindsightPg0: join(root, 'hindsight', 'pg0'),
    hindsightHome: join(root, 'hindsight', 'home'),
    hindsightEnv: join(root, 'hindsight', 'hindsight.env'),
    logs: join(root, 'logs'),
    stateFile: join(root, 'state.json'),
    downloadDir: join(root, '.download'),
    backups: join(root, 'backups'),
    snapshots: join(root, 'snapshots'),
    importDir: join(root, 'import'),
    binDir: join(root, 'bin'),
    homeShim: join(root, 'home-shim'),
    claudeConfigDir: join(root, 'claude-config'),
    managedDir: join(root, 'managed')
  }
}

/** `p` resolved, with symlinks of its deepest existing ancestor followed. */
export function realResolve(p: string): string {
  let cur = resolve(p)
  const rest: string[] = []
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur)
      return rest.length ? join(real, ...rest.reverse()) : real
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return resolve(p)
      rest.push(basename(cur))
      cur = parent
    }
  }
}

/** True when `p` is `base` or lies in it. Compares text only: resolve both first. */
export function inside(p: string, base: string): boolean {
  const rel = relative(base, p)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** Every built-in write goes through this: the resolved path, or `engine.pathOutside` when it leaves the engine root
 * or lands in the user's own engine home, pg0 or LaunchAgents. */
export function assertBuiltinPath(p: string, layout: BuiltinLayout, home: string = os.homedir()): string {
  const real = realResolve(p)
  const root = realResolve(layout.root)
  const forbidden = [...protectedEngineHomes(home), realPg0Dir(home), realLaunchAgentsDir(home)].map(realResolve)
  if (!inside(real, root) || forbidden.some((f) => inside(real, f))) throw new LocalizedError('engine.pathOutside')
  return real
}

/** `p` with the home prefix shown as `~` (display only). */
export function tildify(p: string, home: string = os.homedir()): string {
  if (p === home) return '~'
  return p.startsWith(home + sep) ? `~${p.slice(home.length)}` : p
}

/** The user's own engine homes a protective check refuses: `~/.hermes` and, when set, an absolute `HERMES_HOME`. */
export function protectedEngineHomes(home: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set([realEngineHome(home, {}), realEngineHome(home, env)])]
}
