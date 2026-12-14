import { join } from 'node:path'
import { LocalizedError } from '../../shared/i18n/errors'
import { discoverBaseUrl } from '../engine-api/discovery'
import { readHindsightConfig } from '../hindsight/client'
import { restartDashboard } from '../service'
import type { Engine, EngineVersion } from './types'

const HEALTH_TIMEOUT_MS = 5_000

export interface ExternalEngineOptions {
  /** The user's own engine home (realEngineHome()). */
  home: string
  discover?: (ledger: string) => Promise<string>
  restart?: () => Promise<void>
  fetch?: typeof fetch
}

/** Today's behaviour behind the Engine interface: the user's own engine, which the app never installs, starts or stops
 * (apart from the dashboard kickstart). Read-only towards the engine home. */
export function createExternalEngine(o: ExternalEngineOptions): Engine {
  const home = o.home
  const discover = o.discover ?? discoverBaseUrl
  const restart = o.restart ?? (() => restartDashboard())
  const fetchFn = o.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a))
  const baseUrl = () => discover(join(home, 'spawn-ledger.json'))

  return {
    mode: 'external',
    owned: false,
    home: () => home,
    profileDir: (p) => (p && p !== 'default' ? join(home, 'profiles', p) : home),
    baseUrl,
    hindsight: (profile = 'default') => readHindsightConfig(profile, home),
    // Up/down of the external engine stays with Connection.
    status: () => 'running',
    statusDetail: () => null,
    on: () => () => {},
    start: async () => {},
    stop: async () => {},
    restartBackend: () => restart(),
    async version(): Promise<EngineVersion> {
      let v: unknown
      try {
        const res = await fetchFn(`${await baseUrl()}/api/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) })
        if (res.ok) v = ((await res.json()) as { version?: unknown } | null)?.version
      } catch {
        /* unreachable: unknown */
      }
      return { engine: typeof v === 'string' && v ? v : 'unknown', hindsight: null }
    },
    // The external allowlist is empty: the version comes from the API, and the app has no reason to run the user's binary.
    cli: async () => {
      throw new LocalizedError('engine.cliNotAllowed')
    }
  }
}
