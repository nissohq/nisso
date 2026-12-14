import type { OnboardingStatus } from '../../shared/onboarding'

export interface HomeIntegrationDeps {
  /** The onboarding status in prefs, read at call time. */
  status: () => OnboardingStatus
  /** Writes the inbox-signals skill into the current engine's engine home. */
  installSkill: () => void
  /** Built-in: the engine runs (its core pack is active, so its home exists and `hermes config` works). Default: true. */
  engineReady?: () => boolean
  /** Built-in: called each time the engine comes up; returns the unsubscribe. */
  onEngineReady?: (cb: () => void) => () => void
}

/** What a registration reports: `failed` profiles are retried the next time the engine comes up. */
export type RegisterResult = void | { failed: number }

const log = (what: string) => (e: unknown) => console.error(`${what} failed:`, e instanceof Error ? e.message : e)

/**
 * C1 (final review 28): the app's writes into an engine home (the inbox-signals skill, the app MCP `config set`) wait
 * for a finished onboarding. An existing install is `done`, so its startup stays as before; a new user's engine is
 * untouched until the wizard ends (the done step says so). Writer failures only log, as before.
 */
export function createHomeIntegration(d: HomeIntegrationDeps) {
  let register: (() => Promise<RegisterResult>) | null = null
  const allowed = () => d.status() === 'done'
  const ready = () => d.engineReady?.() ?? true
  // Built-in (coexist check 2026-12-10): before the core pack is active the engine has no home and `hermes config set`
  // exits 1, so the writers wait for the engine and a registration that failed runs again when it comes up.
  let skillDue = false
  let mcpDue = false
  const skill = () => {
    if (!ready()) {
      skillDue = true
      return
    }
    skillDue = false
    try {
      d.installSkill()
    } catch (e) {
      log('Inbox signals skill install')(e)
    }
  }
  const mcp = async () => {
    if (!register) return
    if (!ready()) {
      mcpDue = true
      return
    }
    mcpDue = false
    const r = await register().catch((e) => {
      log('App MCP registration')(e)
      return { failed: 1 }
    })
    if (r && r.failed > 0) mcpDue = true
  }
  d.onEngineReady?.(() => {
    if (!allowed()) return
    if (skillDue) skill()
    if (mcpDue) void mcp()
  })
  return {
    /** At start, after the engine is chosen. */
    startup(): void {
      if (allowed()) skill()
    },
    /** The app MCP server is up: `fn` registers it in every profile (when the build allows it). */
    async mcpReady(fn: () => Promise<RegisterResult>): Promise<void> {
      register = fn
      if (allowed()) await mcp()
    },
    /** The wizard was walked to its end (the service's 'finished' event; leaving a re-run is not one). */
    async finished(): Promise<void> {
      skill()
      await mcp()
    }
  }
}
