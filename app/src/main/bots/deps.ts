import type { EngineAdmin } from '../admin/admin'
import type { CronAdmin } from '../admin/cron'
import type { Prefs } from '../prefs'

/** What the round 24 bot services (create, delete, pause) need; tests pass fakes. */
export interface BotDeps {
  admin: Pick<
    EngineAdmin,
    | 'profiles'
    | 'createProfile'
    | 'deleteProfile'
    | 'exportProfile'
    | 'gatewayStart'
    | 'gatewayStop'
    | 'sessionCount'
    | 'modelInfo'
    | 'setModelEffort'
    | 'toolsets'
    | 'setToolset'
    | 'skills'
    | 'mcpServers'
    | 'setMcpEnabled'
    | 'messagingPlatforms'
    | 'updatePlatform'
    | 'testPlatform'
  >
  cron: Pick<CronAdmin, 'cronJobs' | 'cronPause' | 'cronResume' | 'cronCreate'>
  prefs: Pick<Prefs, 'get' | 'set'>
  /** Throws when bot writes are not allowed here (dev slot not pointed at the mock). Awaited before every write. */
  guard(): Promise<void> | void
  now?(): number
  /** Waits between gateway state polls; tests pass an instant one. */
  sleep?(ms: number): Promise<void>
}
