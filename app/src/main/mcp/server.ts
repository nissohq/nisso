import crypto from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { McpConfig } from './config'
import { registerInboxTools, RateLimiter, type AnswerRecorder, type AskToolsService } from './inbox-tools'
import { registerAppTools, type AppProjects, type AppToolsService } from './app-tools'
import { registerDocTools, type DocProjects, type DocToolsService } from './doc-tools'
import { registerTakeoverTools, type TakeoverToolsService } from './takeover-tools'
import { registerProjectTools, type ProjectToolsService } from './project-tools'
import { registerVpsTools, type VpsToolsService } from './vps-tools'
import { SHARE_PROFILE } from '../../shared/sharing'
import { APP_NAMES } from '../../shared/coexist'

export interface AppMcpOptions {
  /** Inbox tools (message_owner, ask_owner, get_owner_answer and their owner-named legacy aliases) are registered only when given. */
  asks?: AskToolsService
  /** record_owner_answer, next to the inbox tools; never for a profile-less (legacy) url or a share's profile (a guest). */
  talks?: AnswerRecorder
  /** Published-apps tools (publish_app, list_apps, unpublish_app) are registered only when given, and never for a profile-less (legacy) url. */
  apps?: AppToolsService
  /**
   * Document tools (doc_write, doc_append) are registered only when given, never for a profile-less (legacy) url, and
   * not for a bot whose doc tools are off (`enabled`, default on). The author of every write is the profile of the url.
   */
  docs?: { service: DocToolsService; home: string; enabled?: (profile: string) => boolean }
  /** Browser "Take over" tools (request_takeover, takeover_status); never for a profile-less (legacy) url. A getter: the service starts after the MCP. */
  takeover?: () => TakeoverToolsService | null
  /**
   * The VPS set-up tools: only the Mac app gives them (never the VPS's own brain), never for a profile-less (legacy) url
   * or a share's profile (a guest). A getter: it is wired with the IPC table.
   */
  vps?: () => VpsToolsService | null
  /**
   * Project tools (list_projects, propose_project, add_to_project), and the project of the calling conversation for the
   * app and document tools. Nothing of it while the projects are off, for a profile-less (legacy) url or for a guest.
   */
  projects?: ProjectToolsService & AppProjects & DocProjects & { enabled(): boolean; projectContext(): boolean }
  /** Known profile names for /mcp/<secret>/<profile>. */
  profiles?: () => string[]
  config: McpConfig
  /** Called with the new config when the stored port was busy and another one was chosen. */
  saveConfig(c: McpConfig): void
  /** Tests: listen on an ephemeral port and never save. */
  port0?: boolean
}

export interface AppMcp {
  /** http://127.0.0.1:<port>/mcp/<secret> — contains the secret: never log it. */
  url: string
  /** The url of one profile: `${url}/<profile>` (contains the secret: never log it). */
  urlFor(profile: string): string
  stop(): Promise<void>
}

const HOST = '127.0.0.1'

function listen(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (e: Error) => {
      server.off('listening', onListening)
      reject(e)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve((server.address() as AddressInfo).port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, HOST)
  })
}

const PROFILE_NAME = /^[A-Za-z0-9._-]{1,64}$/

/**
 * `/mcp/<secret>` -> 'unknown' (old registrations); `/mcp/<secret>/<name>` with a known profile name -> the name; else null.
 * The pathname is parsed without percent-decoding, so an encoded slash never matches (`new URL` does collapse literal `.`/`..` segments). The secret segment is compared in constant time.
 */
function resolvePath(url: string | undefined, secret: Buffer, profiles: string[]): string | null {
  let pathname: string
  try {
    pathname = new URL(url ?? '', 'http://x').pathname
  } catch {
    return null
  }
  const parts = pathname.split('/')
  if (parts.length < 3 || parts.length > 4 || parts[0] !== '' || parts[1] !== 'mcp') return null
  const got = Buffer.from(parts[2])
  if (got.length !== secret.length || !crypto.timingSafeEqual(got, secret)) return null
  if (parts.length === 3) return 'unknown'
  const name = parts[3]
  if (name === '.' || name === '..' || !PROFILE_NAME.test(name) || !profiles.includes(name)) return null
  return name
}

/**
 * The app's tools for the engine over MCP Streamable HTTP (stateless: a fresh server + transport per request), on 127.0.0.1
 * at /mcp/<secret>[/<profile>]. Every other path gets 404, non-POST 405, any Origin 403.
 */
export async function startAppMcp(opts: AppMcpOptions): Promise<AppMcp> {
  const { asks, apps, config, saveConfig, port0 } = opts
  const secret = Buffer.from(config.secret)
  const limiter = new RateLimiter()
  const proposalLimiter = new RateLimiter()
  let port = 0

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const profile = resolvePath(req.url, secret, opts.profiles?.() ?? [])
    if (profile === null) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found')
      return
    }
    // The engine (a non-browser client) never sends Origin; a browser page trying to reach us does.
    if (req.headers.origin !== undefined) {
      res.writeHead(403, { 'content-type': 'text/plain' }).end('Forbidden')
      return
    }
    // Stateless mode: only POST (no SSE stream, no session to delete).
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'text/plain', allow: 'POST' }).end('Method not allowed')
      return
    }
    const mcp = new McpServer({ name: APP_NAMES.appMcp, version: '1.0.0' })
    const own = profile !== 'unknown' && !SHARE_PROFILE.test(profile.toLowerCase())
    if (asks) registerInboxTools(mcp, asks, profile, limiter, own ? opts.talks : undefined)
    const projects = own && opts.projects?.enabled() ? opts.projects : undefined
    if (projects) registerProjectTools(mcp, projects, profile, proposalLimiter, projects.projectContext())
    if (apps && profile !== 'unknown') registerAppTools(mcp, apps, profile, projects)
    if (opts.docs && profile !== 'unknown' && (opts.docs.enabled?.(profile) ?? true)) registerDocTools(mcp, opts.docs.service, profile, opts.docs.home, projects?.projectContext() ? projects : undefined)
    const takeover = profile !== 'unknown' ? opts.takeover?.() : null
    if (takeover) registerTakeoverTools(mcp, takeover, profile)
    const vps = own ? opts.vps?.() : null
    if (vps) registerVpsTools(mcp, vps, profile)
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableDnsRebindingProtection: true,
      allowedHosts: [`${HOST}:${port}`, `localhost:${port}`]
    })
    res.on('close', () => {
      void transport.close().catch(() => undefined)
      void mcp.close().catch(() => undefined)
    })
    await mcp.connect(transport)
    await transport.handleRequest(req, res)
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      // The message only, never the request URL (it carries the secret).
      console.error('App MCP request failed:', e instanceof Error ? e.message : 'unknown error')
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' }).end('Internal error')
      else res.end()
    })
  })

  if (port0) port = await listen(server, 0)
  else {
    try {
      port = await listen(server, config.port)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e
      port = await listen(server, 0)
      console.warn(`App MCP: port ${config.port} is busy, using ${port}.`)
      try {
        saveConfig({ port, secret: config.secret })
      } catch (err) {
        console.error('App MCP: saving the new port failed:', err instanceof Error ? err.message : 'unknown error')
      }
    }
  }
  console.info(`App MCP listening on ${HOST}:${port}`)

  const base = () => `http://${HOST}:${port}/mcp/${config.secret}`
  return {
    url: base(),
    // A name the path parser would 404 (accents, 'unknown') gets the legacy url, so that profile keeps the inbox tools.
    urlFor: (profile) => (PROFILE_NAME.test(profile) && profile !== 'unknown' && profile !== '.' && profile !== '..' ? `${base()}/${profile}` : base()),
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
  }
}
