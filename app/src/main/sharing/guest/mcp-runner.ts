import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import { GUEST_MCP_LIMITS, GUEST_MCP_TIMES, MCP_NAME, type GuestToolOutcome, type OfferedTool } from '../../../shared/sharing-protocol'
import { guestError } from './errors'
import { basicOf, passes, secretsOf, type LocalServer } from './mcp-config'

// Runs the guest's own MCP servers on the guest's Mac, and calls their tools. What goes back is plain text, cut to the
// limit and redacted against every value of the server's entry; non-text parts are counted, never sent. Nothing the
// host sends is believed here either: a call names a server and a tool that were listed, with arguments within limits.

export interface ToolRunner {
  /** Lists its tools; throws a LocalizedError. */
  start(s: LocalServer): Promise<OfferedTool[]>
  /**
   * `timeoutMs`: what is left of the call's budget, when that is less than the runner's own limit. `secrets`: more to
   * hide, as those of the servers that can be lent but do not run.
   */
  call(server: string, tool: string, args: Record<string, unknown>, signal: AbortSignal, o?: { timeoutMs?: number; secrets?: string[] }): Promise<GuestToolOutcome>
  stop(server?: string): Promise<void>
}

const HIDDEN = '•••'

/** Each secret becomes "•••", the longest first, so that one inside another goes whole. */
export function redact(text: string, secrets: string[]): string {
  let out = text
  // Also as it reads inside a JSON string: a server that sends back its arguments or its environment as JSON; and with
  // its slashes escaped, as some JSON writers do.
  const json = (s: string): string => JSON.stringify(s).slice(1, -1)
  const all = new Set(secrets.flatMap((s) => (s ? [s, json(s), json(s).replaceAll('/', '\\/')] : [])))
  for (const s of [...all].sort((a, b) => b.length - a.length)) out = out.split(s).join(HIDDEN)
  return out
}

/** Within `limit` characters, and saying so when it was cut. */
function cut(text: string, limit: number): string {
  if (text.length <= limit) return text
  const note = (left: number): string => `\n[cut: ${left} characters left out]`
  const keep = limit - note(text.length).length
  return text.slice(0, keep) + note(text.length - keep)
}

/** Every string in it, keys too, redacted; the shape kept. */
function redactDeep(v: unknown, secrets: string[]): unknown {
  if (typeof v === 'string') return redact(v, secrets)
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, secrets))
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) Object.defineProperty(out, redact(k, secrets), { value: redactDeep(x, secrets), enumerable: true, writable: true, configurable: true })
    return out
  }
  return v
}

const START_MS = 30_000
/** Over stdio one message has to fit whole in the SDK's buffer; a result past the limit is still cut, not failed. */
const STDIO_BUFFER = 64 * 1024 * 1024

/** The pids of the stdio children of every runner, so that the app's exit takes them along whatever else happens. */
const children = new Set<number>()
let exitHook = false

/** For tests: the pids the exit would end now. */
export const trackedChildren = (): number[] => [...children]
function track(pid: number | null): void {
  if (pid === null) return
  children.add(pid)
  if (exitHook) return
  exitHook = true
  process.once('exit', () => {
    for (const p of children) {
      try {
        process.kill(p, 'SIGTERM') // only children this module started
      } catch {
        // already gone
      }
    }
  })
}

interface Running {
  client: Client
  transport: Transport
  pid: number | null
  tools: Set<string>
  secrets: string[]
  closed: boolean
}

function transportOf(s: LocalServer): Transport {
  const l = s.launch
  if (l.kind === 'stdio') {
    const base: Record<string, string> = {}
    for (const k of ['PATH', 'HOME', 'LANG']) {
      const v = process.env[k]
      if (v !== undefined) base[k] = v
    }
    return new StdioClientTransport({ command: l.command, args: l.args, env: { ...base, ...l.env }, cwd: l.cwd ?? undefined, stderr: 'ignore', maxBufferSize: STDIO_BUFFER })
  }
  const url = new URL(l.url)
  const headers: Record<string, string> = { ...l.headers }
  // fetch refuses a URL with user info: it goes as Basic auth, as the engine's client would send it.
  const basic = basicOf(url)
  if (basic) {
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) headers.Authorization = basic
    url.username = ''
    url.password = ''
  }
  return new StreamableHTTPClientTransport(url, { requestInit: { headers, redirect: 'error' } })
}

/** What may be offered of a listed tool; null if it cannot be, or would say a secret in its name. */
function offered(t: { name: unknown; description?: unknown; inputSchema?: unknown; annotations?: { readOnlyHint?: unknown } }, secrets: string[]): OfferedTool | null {
  if (typeof t.name !== 'string' || !MCP_NAME.test(t.name) || t.name === '__proto__' || redact(t.name, secrets) !== t.name) return null
  const description = redact(typeof t.description === 'string' ? t.description : '', secrets).slice(0, GUEST_MCP_LIMITS.description)
  const schema = redactDeep(t.inputSchema ?? { type: 'object' }, secrets)
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return null
  let json: string
  try {
    json = JSON.stringify(schema)
  } catch {
    return null
  }
  if (Buffer.byteLength(json) > GUEST_MCP_LIMITS.schema) return null
  return { name: t.name, description, inputSchema: JSON.parse(json) as Record<string, unknown>, readOnly: t.annotations?.readOnlyHint === true }
}

export function createRunner(o: { callTimeoutMs?: number; startTimeoutMs?: number } = {}): ToolRunner {
  const callTimeout = o.callTimeoutMs ?? GUEST_MCP_TIMES.ask
  const startTimeout = o.startTimeoutMs ?? START_MS
  const running = new Map<string, Running>()

  async function close(r: Running): Promise<void> {
    if (r.closed) return
    r.closed = true
    try {
      await r.client.close() // over stdio: stdin closed, then SIGTERM, then SIGKILL
    } catch {
      // gone already
    }
    if (r.pid !== null) children.delete(r.pid)
  }

  async function stopOne(name: string): Promise<void> {
    const r = running.get(name)
    if (!r) return
    running.delete(name)
    await close(r)
  }

  return {
    async start(s) {
      await stopOne(s.name)
      const failed = guestError('mcpStart', { name: s.name })
      const secrets = secretsOf(s)
      let transport: Transport
      try {
        transport = transportOf(s)
      } catch {
        throw failed
      }
      // No capabilities: the server can ask for no model's answer, no roots, nothing of the guest's.
      const client = new Client({ name: 'nisso-guest', version: '1.0.0' }, { capabilities: {} })
      client.onerror = () => {} // its text may hold a secret; the outcome says what happened
      const r: Running = { client, transport, pid: null, tools: new Set(), secrets, closed: false }
      running.set(s.name, r)
      if (transport instanceof StdioClientTransport) {
        // As soon as the child is there: one still connecting when the app quits is ended all the same.
        const spawn = transport.start.bind(transport)
        transport.start = async () => {
          await spawn()
          r.pid = transport.pid
          if (r.closed) return
          track(r.pid)
        }
      }
      try {
        // One deadline for all of it: connecting and every page of the list.
        const deadline = { signal: AbortSignal.timeout(startTimeout), timeout: startTimeout, maxTotalTimeout: startTimeout }
        await client.connect(transport, deadline)
        client.onclose = () => {
          // Ended, by stop() or by itself: its pid is no longer ours to signal.
          r.closed = true
          if (r.pid !== null) children.delete(r.pid)
        }
        const tools: OfferedTool[] = []
        let cursor: string | undefined
        for (let page = 0; page < 16; page++) {
          const list = await client.listTools(cursor ? { cursor } : {}, deadline)
          for (const t of list.tools) {
            if (tools.length >= GUEST_MCP_LIMITS.tools) break
            if (!passes(s.tools, t.name)) continue // what the guest keeps from their own bot is never lent
            const tool = offered(t, secrets)
            if (tool && !r.tools.has(tool.name)) {
              r.tools.add(tool.name)
              tools.push(tool)
            }
          }
          cursor = list.nextCursor
          if (!cursor || tools.length >= GUEST_MCP_LIMITS.tools) break
        }
        if (running.get(s.name) !== r) throw failed // stopped meanwhile
        return tools
      } catch {
        if (running.get(s.name) === r) running.delete(s.name)
        await close(r)
        throw failed
      }
    },

    async call(server, tool, args, signal, o = {}) {
      const r = running.get(server)
      if (!r || !r.tools.has(tool)) return { ok: false, reason: 'notOffered' }
      if (r.closed) return { ok: false, reason: 'failed' }
      if (signal.aborted) return { ok: false, reason: 'gone' }
      let json: string
      try {
        json = JSON.stringify(args)
      } catch {
        return { ok: false, reason: 'refused' }
      }
      if (args === null || typeof args !== 'object' || Array.isArray(args) || json.length > GUEST_MCP_LIMITS.args) return { ok: false, reason: 'refused' }
      // Every server's secrets: one tool may echo what another was given.
      const secrets = [...new Set([...[...running.values()].flatMap((x) => x.secrets), ...r.secrets, ...(o.secrets ?? [])])]
      const text = (t: string): string => cut(redact(t, secrets), GUEST_MCP_LIMITS.result)
      const timeout = Math.max(1, Math.min(callTimeout, o.timeoutMs ?? callTimeout))
      try {
        const result = await r.client.callTool({ name: tool, arguments: JSON.parse(json) as Record<string, unknown> }, undefined, {
          signal,
          timeout,
          maxTotalTimeout: timeout
        })
        const parts: unknown[] = Array.isArray(result.content) ? result.content : []
        const texts: string[] = []
        let dropped = 0
        for (const p of parts) {
          const part = p as { type?: unknown; text?: unknown }
          if (part.type === 'text' && typeof part.text === 'string') texts.push(part.text)
          else dropped++
        }
        return { ok: true, text: text(texts.join('\n')), isError: result.isError === true, dropped }
      } catch (e) {
        if (signal.aborted) return { ok: false, reason: 'gone' }
        if (e instanceof McpError) {
          if (e.code === ErrorCode.RequestTimeout) return { ok: false, reason: 'timeout' }
          if (e.code === ErrorCode.ConnectionClosed) return { ok: false, reason: 'failed' }
          // The server's own error: the model may read it, redacted.
          return { ok: true, text: text(e.message), isError: true, dropped: 0 }
        }
        return { ok: false, reason: 'failed' }
      }
    },

    async stop(server) {
      if (server !== undefined) return stopOne(server)
      await Promise.all([...running.keys()].map(stopOne))
    }
  }
}
