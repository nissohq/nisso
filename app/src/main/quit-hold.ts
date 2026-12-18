export interface QuittingApp {
  on(event: 'before-quit', cb: (e: { preventDefault(): void }) => void): unknown
  quit(): void
}

/**
 * Holds the quit, whoever asks for it and however often, until `stop` is done or the cap is over; then it quits. With
 * `isUp` only if something is up: otherwise it is stopped, and nobody waits for that.
 */
export function holdQuit(app: QuittingApp, o: { stop(): Promise<unknown>; capMs: number; isUp?(): boolean }): void {
  let state: 'runs' | 'stops' | 'stopped' = 'runs'
  app.on('before-quit', (e) => {
    if (state === 'stopped') return
    if (state === 'runs' && o.isUp?.() === false) {
      state = 'stopped'
      void o.stop().catch(() => undefined)
      return
    }
    e.preventDefault()
    if (state === 'stops') return
    state = 'stops'
    const cap = new Promise<void>((resolve) => setTimeout(resolve, o.capMs).unref?.())
    void Promise.race([o.stop().catch(() => undefined), cap]).finally(() => {
      state = 'stopped'
      setImmediate(() => app.quit()) // in the same tick the preventDefault above would overrule it
    })
  })
}
