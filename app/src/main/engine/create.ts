import fs from 'node:fs'
import { dirname, join } from 'node:path'
import type { TokenCrypto } from '../engine-api/token-store'
import { createBuiltinEngine, type ServeAuth } from './builtin'
import { createExternalEngine } from './external'
import { assertBuiltinPath, builtinLayout, realEngineHome, type BuiltinLayout } from './paths'
import type { Engine, EngineMode } from './types'
import { everLentIn } from '../sharing/store'
import type { MemoryBackend } from '../../shared/engine'

/** The serve token, encrypted (safeStorage in the app) in `<userData>/engine/serve-token.bin`, mode 0600. */
export function serveTokenStore(layout: BuiltinLayout, crypto: TokenCrypto): { load(): string | null; save(t: string): void } {
  const file = () => assertBuiltinPath(join(layout.root, 'serve-token.bin'), layout)
  return {
    load() {
      try {
        return crypto.decrypt(fs.readFileSync(file()))
      } catch {
        return null
      }
    },
    save(t) {
      const f = file()
      fs.mkdirSync(dirname(f), { recursive: true })
      const tmp = `${f}.${process.pid}.tmp`
      fs.writeFileSync(tmp, crypto.encrypt(t), { mode: 0o600 })
      fs.renameSync(tmp, f)
    }
  }
}

/** The app's one engine for `mode`: external = today's behaviour on the user's own engine home. */
export function createEngine(mode: EngineMode, deps: { userData: string; memoryBackend: () => MemoryBackend; tokenCrypto?: TokenCrypto; providerPluginsDir?: string }): Engine {
  if (mode === 'builtin') {
    const layout = builtinLayout(deps.userData)
    return createBuiltinEngine({
      layout,
      memoryHomeDir: deps.userData,
      memoryBackend: deps.memoryBackend,
      lspExclude: () => everLentIn(deps.userData),
      tokenStore: deps.tokenCrypto ? serveTokenStore(layout, deps.tokenCrypto) : undefined,
      providerPluginsDir: deps.providerPluginsDir
    })
  }
  return createExternalEngine({ home: realEngineHome() })
}

/** The AuthManager options for an engine: built-in serve (the Mac's, or the VPS's under systemd) gets its token (or no auth behind the flag). */
export function authOptionsFor(engine: Engine): { noAuth?: boolean; staticToken?: string } {
  if (engine.mode !== 'builtin' || !('serveAuth' in engine)) return {}
  const a = (engine as Engine & { serveAuth(): ServeAuth }).serveAuth()
  return 'token' in a ? { staticToken: a.token } : { noAuth: true }
}
