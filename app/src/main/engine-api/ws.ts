import WebSocket from 'ws'
import type { EngineHttp } from './http'

/** The server refused the WebSocket upgrade with an HTTP status (e.g. 401/403). */
export class WsUpgradeError extends Error {
  constructor(readonly statusCode: number | undefined) {
    super(`WebSocket upgrade rejected: ${statusCode}`)
    this.name = 'WsUpgradeError'
  }
}

/** Opens an authenticated the engine WebSocket from the main process (a fresh ticket, or the built-in serve's token), no Origin header. */
export async function openEngineSocket(
  baseUrl: string,
  path: string,
  query: Record<string, string>,
  http: EngineHttp,
  /** Called synchronously right after the socket is created, before it opens: attach message listeners here
   *  when the server speaks first (frames sent together with the upgrade are otherwise lost). */
  prepare?: (ws: WebSocket) => void
): Promise<WebSocket> {
  const auth = await http.wsAuth()
  const url = new URL(path, baseUrl.replace(/^http/, 'ws'))
  for (const [k, v] of Object.entries({ ...query, ...auth })) url.searchParams.set(k, v)
  const ws = new WebSocket(url.toString())
  prepare?.(ws)
  return new Promise<WebSocket>((resolve, reject) => {
    const onOpen = (): void => {
      ws.off('error', onFail)
      ws.off('unexpected-response', onUnexpected)
      resolve(ws)
    }
    const onFail = (e: Error): void => {
      ws.off('open', onOpen)
      reject(e)
    }
    const onUnexpected = (_req: unknown, res: { statusCode?: number }): void => {
      ws.off('open', onOpen)
      ws.off('error', onFail)
      ws.on('error', () => {}) // terminate() on a CONNECTING socket emits 'error'
      ws.terminate()
      reject(new WsUpgradeError(res.statusCode))
    }
    ws.once('open', onOpen)
    ws.once('error', onFail)
    ws.once('unexpected-response', onUnexpected)
  })
}
