import { appEnv } from '../app-env'
// The running app MCP's url builder, set by index.ts once `startDesktopMcp` resolved; `createBot` registers a new
// bot with it without an app restart. Null until then (the create step says it will be wired on the next start).
let urlFor: ((profile: string) => string) | null = null

export function setAppMcpUrlFor(fn: ((profile: string) => string) | null): void {
  urlFor = fn
}

export function appMcpUrlFor(): ((profile: string) => string) | null {
  return urlFor
}

/** Same gate as at startup: only the packaged app owns the engine registration; dev opts in with NISSO_REGISTER_MCP=1. */
export function appMcpGate(isPackaged: boolean, env: Record<string, string | undefined>): boolean {
  return isPackaged || appEnv('REGISTER_MCP', env) === '1'
}
