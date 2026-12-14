import fs from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'
import { APP_NAMES } from '../../../shared/coexist'
import { PREDECESSOR_APP_MCP } from '../../../shared/legacy-names'
import type { OwnMcpView } from '../../../shared/sharing-guest'
import { MCP_NAME } from '../../../shared/sharing-protocol'
import { parseEnv } from '../engine-ops'

// The guest's own MCP servers, as their main bot runs them. This is the only module that sees how one is started:
// what leaves the guest's Mac is the names, the tools and the redacted results (mcp-runner), never a launch. Read only.

export type Launch =
  | { kind: 'stdio'; command: string; args: string[]; env: Record<string, string>; cwd: string | null }
  | { kind: 'http'; url: string; headers: Record<string, string> }
/** The entry's own `tools` filter, as the engine reads it (tools/mcp_tool_registration.py `_make_tool_filter`, and
 * admin.ts `toolFilter`): `include` is a whitelist that wins over `exclude`; `include: []` lets nothing through. */
export interface ToolFilter {
  include: string[] | null
  exclude: string[]
}
export interface LocalServer {
  name: string
  launch: Launch
  /** The value of every `${VAR}` the entry names: a secret wherever it lands. */
  vars?: string[]
  /** Null: every tool. */
  tools?: ToolFilter | null
}

export function toolFilter(v: unknown): ToolFilter | null {
  if (!isObj(v)) return null
  const names = (x: unknown): string[] | null =>
    typeof x === 'string' ? [x] : Array.isArray(x) ? x.filter((n): n is string => typeof n === 'string') : null
  const include = names(own(v, 'include'))
  const exclude = names(own(v, 'exclude')) ?? []
  if (include === null && exclude.length === 0) return null
  return { include, exclude }
}

/** Whether the filter lets this tool through. */
export const passes = (f: ToolFilter | null | undefined, tool: string): boolean =>
  !f ? true : f.include !== null ? f.include.includes(tool) : !f.exclude.includes(tool)

/** The Basic header a URL's user info is sent as (fetch refuses user info in the URL); null without user info. */
export function basicOf(url: URL): string | null {
  if (!url.username && !url.password) return null
  const plain = (v: string): string => {
    try {
      return decodeURIComponent(v)
    } catch {
      return v
    }
  }
  return 'Basic ' + Buffer.from(`${plain(url.username)}:${plain(url.password)}`).toString('base64')
}
type Refused = OwnMcpView['refused']
type Why = Refused[number]['why']

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const own = (o: Obj, key: string): unknown => (Object.hasOwn(o, key) ? o[key] : undefined)
/** As the engine reads a name in its config. */
const word = (v: unknown): string => (v === undefined || v === null || typeof v === 'object' ? '' : String(v).trim().toLowerCase())
/** A scalar as the engine would pass it on; null for anything else. */
const scalar = (v: unknown): string | null => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : null)

const APP_MCP_NAMES = new Set<string>([APP_NAMES.appMcp, PREDECESSOR_APP_MCP])
const APP_MCP_URL = /\/mcp\/[0-9a-f]{64}/i
const ENV_REF = /\$\{([^}]+)\}/g
const refName = (ref: string): string => ref.trim().replace(/^env:/, '').trim()

const readText = (path: string): string | null => {
  try {
    return fs.readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

/** The names under `mcp_servers:` of a config that YAML cannot read: they are all broken, but they are shown. */
function namesByLine(text: string): string[] {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((l) => /^mcp_servers\s*:\s*(#.*)?$/.test(l))
  if (start < 0) return []
  const names: string[] = []
  let indent: number | null = null
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() || /^\s*#/.test(line)) continue
    const lead = line.length - line.trimStart().length
    if (lead === 0) break
    indent ??= lead
    if (lead !== indent) continue
    const m = /^\s*(?:"([^"]*)"|'([^']*)'|([^:#'"][^:#]*?))\s*:/.exec(line)
    const name = m && (m[1] ?? m[2] ?? m[3])
    if (name && !names.includes(name)) names.push(name)
  }
  return names
}

function launchOf(e: Obj, expand: (s: string) => string): Launch | null {
  const command = own(e, 'command')
  const url = own(e, 'url')
  if ((command === undefined) === (url === undefined)) return null
  if (command !== undefined) {
    if (typeof command !== 'string' || !command.trim()) return null
    const rawArgs = own(e, 'args') ?? []
    const rawEnv = own(e, 'env') ?? {}
    const cwd = own(e, 'cwd') ?? null
    if (!Array.isArray(rawArgs) || !isObj(rawEnv) || (cwd !== null && typeof cwd !== 'string')) return null
    const args = rawArgs.map(scalar)
    if (args.some((a) => a === null)) return null
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(rawEnv)) {
      const value = scalar(v)
      if (value === null || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) return null
      env[k] = expand(value)
    }
    return { kind: 'stdio', command: expand(command), args: (args as string[]).map(expand), env, cwd: cwd === null ? null : expand(cwd) }
  }
  if (typeof url !== 'string' || !/^https?:\/\//i.test(expand(url).trim())) return null
  const rawHeaders = own(e, 'headers') ?? {}
  if (!isObj(rawHeaders)) return null
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(rawHeaders)) {
    const value = scalar(v)
    if (value === null || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(k)) return null
    headers[k] = expand(value)
  }
  return { kind: 'http', url: expand(url).trim(), headers }
}

/** The guest's main bot's servers: `<home>/config.yaml`, `${VAR}` from `<home>/.env`. */
export function readLendable(home: string): { servers: LocalServer[]; refused: Refused } {
  const text = readText(join(home, 'config.yaml'))
  if (text === null) return { servers: [], refused: [] }
  let config: unknown
  try {
    // As the engine's YAML 1.1 reader sees it; through JSON, so that no object of YAML's gets any further.
    config = JSON.parse(JSON.stringify(parse(text, { version: '1.1', logLevel: 'error' }) ?? {}))
  } catch {
    return { servers: [], refused: namesByLine(text).map((name) => ({ name, why: 'broken' as const })) }
  }
  const all = isObj(config) ? own(config, 'mcp_servers') : undefined
  if (!isObj(all)) return { servers: [], refused: [] }
  const env = parseEnv(readText(join(home, '.env')) ?? '')
  const known = (ref: string): boolean => Object.hasOwn(env, refName(ref)) && env[refName(ref)] !== ''
  const expand = (s: string): string => s.replace(ENV_REF, (all, ref: string) => (known(ref) ? env[refName(ref)] : all))

  const servers: LocalServer[] = []
  const refused: Refused = []
  const refuse = (name: string, why: Why): void => void refused.push({ name, why })
  for (const [name, e] of Object.entries(all)) {
    if (!isObj(e)) {
      refuse(name, 'broken')
      continue
    }
    if (['false', '0', 'no', 'off'].includes(word(own(e, 'enabled'))) || ['true', '1', 'yes', 'on'].includes(word(own(e, 'disabled')))) continue
    if (!MCP_NAME.test(name) || name === '__proto__') {
      refuse(name, 'broken')
      continue
    }
    const raw = JSON.stringify(e)
    if (APP_MCP_NAMES.has(name) || APP_MCP_URL.test(raw) || APP_MCP_URL.test(expand(raw))) {
      refuse(name, 'app')
      continue
    }
    if (word(own(e, 'auth')) === 'oauth' || own(e, 'oauth') !== undefined) {
      refuse(name, 'oauth')
      continue
    }
    if (word(own(e, 'transport')) === 'sse') {
      refuse(name, 'sse')
      continue
    }
    const launchKeys: Obj = {}
    for (const k of ['command', 'args', 'env', 'cwd', 'url', 'headers']) if (Object.hasOwn(e, k)) launchKeys[k] = e[k]
    if ([...JSON.stringify(launchKeys).matchAll(ENV_REF)].some((m) => !known(m[1]))) {
      refuse(name, 'variable')
      continue
    }
    const launch = launchOf(e, expand)
    const vars = [...new Set([...JSON.stringify(launchKeys).matchAll(ENV_REF)].map((m) => env[refName(m[1])]))]
    if (!launch) refuse(name, 'broken')
    else servers.push({ name, launch, vars, tools: toolFilter(own(e, 'tools')) })
  }
  return { servers, refused }
}

const SHORTEST = 4
const LONG_ARG = 8
/** A segment of a URL's path this long may well be a key (`/mcp/<token>`). */
const LONG_SEGMENT = 16

/** Every value of the entry worth hiding: env and header values, a URL's user info, query and long path segments, the
 * Basic header made of the user info, arguments of 8 characters or more, and the value of every `${VAR}` wherever it
 * landed. A value under 4 characters (`1`, `on`) is no key, and hiding it would blank out every result. */
export function secretsOf(s: LocalServer): string[] {
  const out = new Set<string>()
  const add = (v: string, min = SHORTEST): void => {
    if (v.length >= min) out.add(v)
  }
  const decoded = (v: string): string => {
    try {
      return decodeURIComponent(v)
    } catch {
      return v
    }
  }
  for (const v of s.vars ?? []) add(v)
  const l = s.launch
  if (l.kind === 'stdio') {
    for (const v of Object.values(l.env)) add(v)
    for (const a of l.args) add(a, LONG_ARG)
    return [...out]
  }
  for (const v of Object.values(l.headers)) {
    add(v)
    // `Bearer <token>`: the token alone too, as an error might quote it.
    for (const part of v.split(/\s+/)) add(part, LONG_ARG)
  }
  let url: URL | null = null
  try {
    url = new URL(l.url)
  } catch {
    add(l.url)
  }
  if (url) {
    for (const v of [url.username, url.password]) {
      add(v)
      add(decoded(v))
    }
    const basic = basicOf(url)
    if (basic) {
      add(basic)
      add(basic.slice('Basic '.length))
    }
    for (const seg of url.pathname.split('/')) {
      add(seg, LONG_SEGMENT)
      add(decoded(seg), LONG_SEGMENT)
    }
    const query = url.search.replace(/^\?/, '')
    add(query)
    for (const pair of query.split('&')) {
      const value = pair.slice(pair.indexOf('=') + 1)
      if (!pair.includes('=')) continue
      add(value)
      add(decoded(value.replace(/\+/g, ' ')))
    }
  }
  return [...out]
}
