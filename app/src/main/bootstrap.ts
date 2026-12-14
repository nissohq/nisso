export interface BootstrapDeps<S> {
  createServices: () => Promise<S>
  registerIpc: (s: S) => void
  start: (s: S) => void
  registerFallbackIpc: (e: unknown) => void
  createWindow: () => void
}

// The window is made whatever happens: the app stays visible when the start fails.
export async function bootstrap<S>(d: BootstrapDeps<S>): Promise<void> {
  try {
    try {
      const s = await d.createServices()
      d.registerIpc(s)
      d.start(s)
    } catch (e) {
      console.error('the engine startup failed:', e)
      d.registerFallbackIpc(e)
    }
  } catch (e) {
    console.error('the engine fallback registration failed:', e)
  } finally {
    d.createWindow()
  }
}
