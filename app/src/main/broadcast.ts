/** The pure broadcaster: windows come from a callback, so the core can use it without Electron. The app's one
 * instance over every BrowserWindow lives in `broadcast-electron.ts`. */
export type Sink = (channel: string, args: unknown[]) => void

export interface Broadcaster {
  send(channel: string, ...args: unknown[]): void
  addSink(sink: Sink): () => void
}

type WindowLike = { isDestroyed(): boolean; webContents: { send(ch: string, ...a: unknown[]): void } }

export function createBroadcaster(windows: () => WindowLike[]): Broadcaster {
  const sinks = new Set<Sink>()
  return {
    send(channel, ...args) {
      for (const w of windows()) {
        if (w.isDestroyed()) continue
        try {
          w.webContents.send(channel, ...args)
        } catch {
          /* one broken window must not block the rest */
        }
      }
      for (const sink of [...sinks]) {
        try {
          sink(channel, args)
        } catch {
          /* a broken sink must not block the rest */
        }
      }
    },
    addSink(sink) {
      sinks.add(sink)
      return () => void sinks.delete(sink)
    }
  }
}
