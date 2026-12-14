// `--smoke` (29): the release check starts the packaged app, loads the renderer in a hidden window and exits
// 0 when it loaded, 1 when it failed or did not load within 30 s. Nothing else runs (no single-instance lock,
// prefs, engine, skill install, MCP registration or phone bridge): a CI smoke run never writes into an engine home.

export const SMOKE_FLAG = '--smoke'
export const SMOKE_TIMEOUT_MS = 30_000

export function isSmoke(argv: readonly string[]): boolean {
  return argv.includes(SMOKE_FLAG)
}

export interface SmokeWindow {
  loadFile(p: string): Promise<void>
  webContents: { once(ev: 'did-finish-load' | 'did-fail-load', cb: () => void): void }
}

export interface SmokeDeps {
  createWindow(): SmokeWindow
  rendererFile: string
  exit(code: number): void
  timeoutMs?: number
}

export function runSmoke(deps: SmokeDeps): void {
  let done = false
  const finish = (code: number, why?: string) => {
    if (done) return
    done = true
    clearTimeout(timer)
    if (why) console.error(`[smoke] ${why}`)
    deps.exit(code)
  }
  const timer = setTimeout(() => finish(1, 'the renderer did not load in time'), deps.timeoutMs ?? SMOKE_TIMEOUT_MS)
  const win = deps.createWindow()
  win.webContents.once('did-finish-load', () => finish(0))
  win.webContents.once('did-fail-load', () => finish(1, 'the renderer failed to load'))
  win.loadFile(deps.rendererFile).catch((e: unknown) => finish(1, e instanceof Error ? e.message : String(e)))
}
