import fs from 'node:fs'
import { join } from 'node:path'
import { isMemoryProfile } from '../../shared/memory-view'
import { profileNames } from './builtin-config'
import { assertBuiltinPath, type BuiltinLayout } from './paths'

/** Model-provider plugins the app ships for the built-in engine (`app/engine/plugins/<name>`, packaged as
 * `engine-plugins/<name>`). The engine loads `$HERMES_HOME/plugins/model-providers/<name>/` per profile home, so each one
 * is copied into the root home and every profile home. */
export const PROVIDER_PLUGINS = ['claude-subscription-directsdk'] as const

const MANIFEST = 'plugin.yaml'

function readManifest(dir: string): string | null {
  try {
    return fs.readFileSync(join(dir, MANIFEST), 'utf8')
  } catch {
    return null
  }
}

/** Copies the shipped provider plugins (`srcRoot/<name>`) into the engine homes: every home, or only `opts.profile`'s.
 * A copy whose plugin.yaml equals the shipped one is left alone; any other is replaced whole. Returns the number of
 * copies written. Never throws: a failed copy is logged and the engine runs without that provider. */
export function ensureProviderPlugins(layout: BuiltinLayout, srcRoot: string, opts: { profile?: string } = {}): number {
  if (opts.profile !== undefined && (opts.profile === 'default' || !isMemoryProfile(opts.profile))) return 0
  const homes =
    opts.profile !== undefined
      ? [join(layout.home, 'profiles', opts.profile)]
      : [layout.home, ...profileNames(layout).map((n) => join(layout.home, 'profiles', n))]
  let written = 0
  for (const name of PROVIDER_PLUGINS) {
    const src = join(srcRoot, name)
    const want = readManifest(src)
    if (want === null) continue
    for (const home of homes) {
      try {
        if (!fs.existsSync(home)) continue
        const dest = assertBuiltinPath(join(home, 'plugins', 'model-providers', name), layout)
        if (readManifest(dest) === want) continue
        const tmp = `${dest}.tmp-${process.pid}`
        fs.rmSync(tmp, { recursive: true, force: true })
        fs.mkdirSync(join(home, 'plugins', 'model-providers'), { recursive: true })
        fs.cpSync(src, tmp, { recursive: true, filter: (p) => !p.includes('__pycache__') })
        fs.rmSync(dest, { recursive: true, force: true })
        fs.renameSync(tmp, dest)
        written++
      } catch (e) {
        console.error(`Engine: could not install the ${name} plugin into ${home}:`, e instanceof Error ? e.message : e)
      }
    }
  }
  return written
}
