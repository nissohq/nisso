/** The engine contract: everything the app needs to know about where the engine lives and how it runs. */

import type { EngineMode, EngineStatus, EngineVersion } from '../../shared/engine'

/** A backup (or its restore) of a 4 GB home takes about a minute on an idle Mac, longer right after a start. Cut off at the
 * usual limit of a command, it would keep the old engine for good. */
export const BACKUP_TIMEOUT_MS = 20 * 60_000

export type { EngineMode, EngineStatus, EngineVersion }

export interface HindsightConfig {
  apiUrl: string
  bankId: string | null
}

export interface CliResult {
  code: number
  stdout: string
  stderr: string
}

export interface Engine {
  readonly mode: EngineMode
  /** True when the app owns (installs, starts, stops) the engine. */
  readonly owned: boolean
  /** The engine home (HERMES_HOME) of this engine. */
  home(): string
  profileDir(profile: string): string
  /** Built-in: copies the app's shipped model-provider plugins into a profile created after the engine started. */
  ensureProfilePlugins?(profile: string): void
  baseUrl(): Promise<string>
  hindsight(profile?: string): Promise<HindsightConfig>
  status(): EngineStatus
  /** An i18n code explaining the status (e.g. `engine.gatewayUnverified`), or null. */
  statusDetail(): string | null
  /** Params of the statusDetail code (e.g. `{ name }` for `engine.childDegraded`). */
  statusParams?(): Record<string, string>
  /** Built-in: serve (and the gateway unless it is gated) runs; Hindsight does not count. For the upgrade's verify. */
  coreHealthy?(): boolean
  /** Built-in: the serve process that takes the turns; null while it does not run. */
  servePid?(): number | null
  /** Built-in: called at every change of `servePid`, also one that the status does not show. Returns the unsubscribe. */
  onServe?(cb: () => void): () => void
  /** Built-in: how often the app itself took serve down so far (a stop, a restart); a crash does not count. */
  serveStops?(): number
  /** Subscribe to status changes; returns the unsubscribe. */
  on(ev: 'status', cb: (s: EngineStatus) => void): () => void
  /** `gateway: false` (a move's trial, spec 30 §4.6): everything but the gateway. Default: everything.
   * `hindsight: true` (a move restoring a Hindsight database, review I2): Hindsight and pg0 start for this run whatever
   * the memory backend in prefs says; refused with `homebase.hindsightMissing` when this machine has no Hindsight. */
  start(opts?: { gateway?: boolean; hindsight?: boolean }): Promise<void>
  stop(opts?: { graceMs?: number }): Promise<void>
  restartBackend(): Promise<void>
  /** Built-in: restart the children that gave up (`degraded`). */
  retry?(): Promise<void>
  version(): Promise<EngineVersion>
  /** `opts.cwd` (built-in: inside the engine root) is where the command runs, e.g. where `backup` writes its file.
   * `opts.homeShim` (built-in): HOME is the engine's home shim, for the profile lifecycle commands (fix wave C1).
   * Built-in only: `opts.env` is added to the environment, `opts.timeoutMs` replaces the usual time limit. */
  cli(args: string[], opts?: { cwd?: string; homeShim?: boolean; env?: Record<string, string>; timeoutMs?: number }): Promise<CliResult>
  /** Built-in only: how to run this engine's `hermes` interactively (a pty), with its own HERMES_HOME. Null while no
   * core pack is active. External engines have none: the app never runs the user's binary for them except via PATH. */
  cliCommand?(): { file: string; env: Record<string, string>; cwd: string } | null
}
