import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { AUTH_TIMEOUT_MS, ServerUnreachableError, type AuthManager } from './auth'
import { untilAborted } from './deadline'
import { createPkce } from './pkce'
import { tMain } from '../i18n'

const successHtml = (): string => `<p>${tMain('errors.login.success')}</p>`

interface CallbackResult {
  code: string
}

export async function runNativeLogin(
  baseUrl: string,
  auth: AuthManager,
  openExternal: (url: string) => Promise<void>,
  timeoutMs = 300_000,
  fetchFn: typeof fetch = fetch,
  exchangeTimeoutMs = AUTH_TIMEOUT_MS
): Promise<void> {
  const { verifier, challenge, state } = createPkce()
  let server: Server | undefined
  let timer: NodeJS.Timeout | undefined
  try {
    let settle!: { resolve: (r: CallbackResult) => void; reject: (e: Error) => void }
    const callback = new Promise<CallbackResult>((resolve, reject) => (settle = { resolve, reject }))
    callback.catch(() => {})

    server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (u.pathname !== '/callback') {
        res.writeHead(404).end()
        return
      }
      const error = u.searchParams.get('error')
      if (error) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<p>${tMain('errors.login.failed')}</p>`)
        const desc = u.searchParams.get('error_description')
        settle.reject(new Error(desc ? `${error}: ${desc}` : error))
        return
      }
      const code = u.searchParams.get('code')
      if (u.searchParams.get('state') !== state || !code) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<p>${tMain('errors.login.failed')}</p>`)
        settle.reject(new Error('Login failed: state mismatch'))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(successHtml())
      settle.resolve({ code })
    })
    const srv = server
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject)
      srv.listen(0, '127.0.0.1', () => resolve())
    })
    const port = (srv.address() as AddressInfo).port
    const redirectUri = `http://127.0.0.1:${port}/callback`

    const authorize = new URL(`${baseUrl}/auth/native/authorize`)
    authorize.searchParams.set('code_challenge', challenge)
    authorize.searchParams.set('code_challenge_method', 'S256')
    authorize.searchParams.set('redirect_uri', redirectUri)
    authorize.searchParams.set('state', state)
    authorize.searchParams.set('provider', 'basic')

    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Login timeout')), timeoutMs)
    })
    await openExternal(authorize.toString())
    const { code } = await Promise.race([callback, timeout])

    const signal = AbortSignal.timeout(exchangeTimeoutMs)
    let res: Response
    try {
      res = await untilAborted(
        fetchFn(`${baseUrl}/auth/native/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ code, code_verifier: verifier }),
          signal
        }),
        signal
      )
    } catch (e) {
      throw new ServerUnreachableError(e instanceof Error ? e.message : undefined)
    }
    if (!res.ok) throw new Error(`Token exchange failed with status ${res.status}`)
    let body: unknown
    try {
      body = await untilAborted(res.json(), signal)
    } catch (e) {
      throw signal.aborted ? new ServerUnreachableError(e instanceof Error ? e.message : undefined) : e
    }
    auth.acceptTokenResponse(body)
  } finally {
    if (timer) clearTimeout(timer)
    server?.close()
    server?.closeAllConnections()
  }
}
