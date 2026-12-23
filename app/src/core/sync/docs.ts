import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { isMap, parseDocument, type Document } from 'yaml'
import { BOT_NAME } from '../../shared/bots'
import { ENV_SETTING } from '../../main/sharing/profile-files'
import { nissoProfileHome } from '../move/nisso'
import { APP_MCP_KEYS, dropOwnBrowser, isMachineEnv, keepOwnBrowser, MAX_BOT_BYTES, MAX_FILE_BYTES, SHARED_DIRS } from './seed'

/**
 * The shared set as documents (spec 2026-12-12 §5): one logical path per file of a bot, the same on both machines.
 *
 * - `bot/<profile>/<rel>` for config.yaml (its shared form, §5.3), SOUL.md, profile.yaml, skills/**, skins/**;
 * - `bot/<profile>/env` for the .env keys (§6): a JSON map of name → entry, every value sealed with the sync key.
 *
 * MEMORY.md / USER.md are shared memory (§7.3, phase 4), not documents here.
 */

export const DOC_FILES: readonly string[] = ['config.yaml', 'SOUL.md', 'profile.yaml']
export const ENV_DOC = 'env'
export { BOT_NAME }

/**
 * §5.3 the overlay: the keys of config.yaml that are this machine's own. Never pushed; kept from the local file when a
 * shared form is written. `platforms.<p>.enabled` is each machine's own switch (its local listeners such as
 * `api_server`, and an older Nisso's messaging channels, which must not start on the other machine), `terminal.cwd` a
 * machine path.
 */
export const OVERLAY_PATHS: readonly (readonly string[])[] = [['terminal', 'cwd']]

export const sha256 = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex')

/** An owner's project, or a switch: `projects/settings.json`, `projects/questions.json` (`project-sync.ts`). */
export const PROJECT_DOC = /^projects\/([A-Za-z0-9_-]{1,64})\.json$/

/** Docs without a file of their own: a cron job's definition and the handover's last-run note (phase 3), the projects. */
export const isVirtualRel = (rel: string): boolean => rel === 'cronrun.json' || /^cronlast-(mac|vps)\.json$/.test(rel) || /^cron\/[A-Za-z0-9_-]{1,64}\.json$/.test(rel) || PROJECT_DOC.test(rel)

export const docPath = (profile: string, rel: string): string => `bot/${profile}/${rel}`

export function parseDocPath(p: string): { profile: string; rel: string } | null {
  const m = /^bot\/([^/]+)\/(.+)$/.exec(p)
  if (!m || !BOT_NAME.test(m[1])) return null
  const rel = m[2]
  if (rel.split('/').some((s) => s === '' || s === '.' || s === '..')) return null
  if (rel !== ENV_DOC && !DOC_FILES.includes(rel) && !SHARED_DIRS.some((d) => rel.startsWith(`${d}/`)) && !isVirtualRel(rel)) return null
  return { profile: m[1], rel }
}

/** The platforms and Mac-only MCP servers whose `enabled` stays local (from the overlay's point of view). */
export interface OverlayContext {
  /** MCP servers of this bot placed "only on this Mac" (§9). */
  macOnly: ReadonlySet<string>
  /** This machine is the VPS: a Mac-only server is written `enabled: false` here. */
  isVps: boolean
}

function platformNames(doc: Document): string[] {
  const p = doc.get('platforms', true)
  return isMap(p) ? p.items.map((i) => String((i.key as { value?: unknown })?.value ?? i.key)) : []
}

function serverNames(doc: Document): string[] {
  const p = doc.get('mcp_servers', true)
  return isMap(p) ? p.items.map((i) => String((i.key as { value?: unknown })?.value ?? i.key)) : []
}

/** The messaging platforms that this config.yaml switches off. */
export function switchedOff(text: string): string[] {
  const doc = parseDocument(text)
  return doc.errors.length ? [] : platformNames(doc).filter((p) => doc.getIn(['platforms', p, 'enabled']) === false)
}

/** config.yaml's shared form: the overlay keys removed (comments and order kept). */
export function sharedConfigDoc(text: string, macOnly: ReadonlySet<string> = new Set()): string {
  const doc = parseDocument(text)
  if (doc.errors.length || !isMap(doc.contents)) return text
  for (const name of APP_MCP_KEYS) if (doc.hasIn(['mcp_servers', name])) doc.deleteIn(['mcp_servers', name])
  for (const p of platformNames(doc)) if (doc.hasIn(['platforms', p, 'enabled'])) doc.deleteIn(['platforms', p, 'enabled'])
  for (const s of serverNames(doc)) if (macOnly.has(s) && doc.hasIn(['mcp_servers', s, 'enabled'])) doc.deleteIn(['mcp_servers', s, 'enabled'])
  for (const path of OVERLAY_PATHS) if (doc.hasIn(path)) doc.deleteIn(path)
  dropOwnBrowser(doc)
  return doc.toString()
}

/** config.yaml as written here: the shared form plus this machine's overlay from its current file. */
export function writtenConfig(local: string | null, shared: string, o: OverlayContext): string {
  const doc = parseDocument(shared)
  if (doc.errors.length || !isMap(doc.contents)) return shared
  const mine = local ? parseDocument(local) : null
  const ok = mine && !mine.errors.length && isMap(mine.contents)
  if (ok) {
    for (const name of APP_MCP_KEYS) {
      const entry = mine.getIn(['mcp_servers', name], true)
      if (entry !== undefined) doc.setIn(['mcp_servers', name], entry)
    }
    for (const p of platformNames(mine)) {
      const v = mine.getIn(['platforms', p, 'enabled'])
      if (v !== undefined && doc.hasIn(['platforms', p])) doc.setIn(['platforms', p, 'enabled'], v)
    }
    for (const path of OVERLAY_PATHS) {
      const v = mine.getIn(path, true)
      if (v !== undefined) doc.setIn(path, v)
    }
    keepOwnBrowser(doc, mine, o.isVps)
  }
  for (const s of serverNames(doc)) {
    if (!o.macOnly.has(s)) continue
    if (o.isVps) doc.setIn(['mcp_servers', s, 'enabled'], false)
    else if (ok && mine.hasIn(['mcp_servers', s, 'enabled'])) doc.setIn(['mcp_servers', s, 'enabled'], mine.getIn(['mcp_servers', s, 'enabled']))
  }
  return doc.toString()
}

// ---- .env as a sealed, per-key document (§6) ----

export interface EnvEntry {
  /** The sealed value (base64 of v1|iv|tag|ciphertext), or null for a removed key. */
  v: string | null
  /** HMAC-SHA256 of the plain value with the sync key: equal values compare equal without the hub seeing them. */
  h: string
  /** The save time, on the hub's clock. */
  at: number
  by: string
  /** The env doc's rev that set this entry (the hub fills it): a key is a conflict only if it changed after a push's base. */
  r?: number
}
export type EnvDoc = Record<string, EnvEntry>

const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/

/** The shared keys of a .env (names → raw value text as written), engine settings left out. */
export function envKeys(text: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const l of text.split('\n')) {
    const m = ENV_LINE.exec(l)
    if (m && !ENV_SETTING.test(m[1])) out.set(m[1], m[2])
  }
  return out
}

/** The env entry's value check (removed keys hash as the empty marker). */
export const valueMac = (key: Buffer, plain: string | null): string => createHmac('sha256', key).update(plain === null ? '\u0000removed' : `v:${plain}`).digest('hex')

/** AES-256-GCM with the sync key; the core/secret-box layout. */
export function sealWith(key: Buffer, plain: string): string {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()])
  return Buffer.concat([Buffer.from('v1'), iv, c.getAuthTag(), body]).toString('base64')
}

export function openWith(key: Buffer, sealed: string): string {
  const b = Buffer.from(sealed, 'base64')
  if (b.subarray(0, 2).toString() !== 'v1') throw new Error('sync: unknown sealed value')
  const d = createDecipheriv('aes-256-gcm', key, b.subarray(2, 14))
  d.setAuthTag(b.subarray(14, 30))
  return Buffer.concat([d.update(b.subarray(30)), d.final()]).toString('utf8')
}

/**
 * The keys that changed since `base` (name → plain value or null when removed). A value compares by its plain text,
 * so a re-seal never looks like an edit.
 */
export function envDelta(local: Map<string, string>, base: Map<string, string>): Map<string, string | null> {
  const out = new Map<string, string | null>()
  for (const [k, v] of local) if (base.get(k) !== v) out.set(k, v)
  for (const k of base.keys()) if (!local.has(k)) out.set(k, null)
  return out
}

/**
 * The `at` of a value that was already here when this machine began to hold it back, so its age is not known. Such a
 * value only fills a gap; between two of them the machine that runs the platform has the one in use.
 */
export const HELD_AT = 0
export const HELD_IN_USE_AT = 1

/** The hub's per-key merge: a key keeps the later save; returns the merged doc and the keys where the incoming lost. */
export function mergeEnvDoc(cur: EnvDoc, incoming: EnvDoc, baseRev = Number.MAX_SAFE_INTEGER, rev = 0): { doc: EnvDoc; lost: string[]; won: string[] } {
  const doc: EnvDoc = { ...cur }
  const lost: string[] = []
  const won: string[] = []
  for (const [k, e] of Object.entries(incoming)) {
    const c = cur[k]
    if (c && c.h === e.h) continue
    if (c && Math.min(c.at, e.at) <= HELD_IN_USE_AT) {
      // Not two edits of the owner, so nothing to tell.
      if (c.v === null || e.at > c.at) doc[k] = { ...e, r: rev }
      continue
    }
    // Changed on the other machine since this one last saw the doc: a real conflict on this key.
    const concurrent = !!c && c.by !== e.by && (c.r ?? 0) > baseRev
    if (!c || !concurrent || e.at >= c.at) {
      doc[k] = { ...e, r: rev }
      if (concurrent) won.push(k)
    } else lost.push(k)
  }
  return { doc, lost, won }
}

/** .env as written here: this machine's engine settings and line order kept, the shared keys set from the doc. */
export function writtenEnv(local: string, shared: Map<string, string>): string {
  const out: string[] = []
  const done = new Set<string>()
  for (const l of local.split('\n')) {
    const m = ENV_LINE.exec(l)
    if (!m || ENV_SETTING.test(m[1])) {
      if (l !== '' || out.length) out.push(l)
      continue
    }
    if (shared.has(m[1])) {
      out.push(`${m[1]}=${shared.get(m[1])}`)
      done.add(m[1])
    }
    // a shared key the doc no longer has: removed on the other machine
  }
  while (out.length && out[out.length - 1] === '') out.pop()
  for (const [k, v] of shared) if (!done.has(k)) out.push(`${k}=${v}`)
  return out.length ? `${out.join('\n')}\n` : ''
}

// ---- reading a bot's documents from disk ----

export interface LocalDoc {
  path: string
  /** The shared form (config.yaml without its overlay); for `env`, null (handled per key). */
  content: Buffer | null
  sha256: string
}

/**
 * A bot's file documents as they are on disk now (size limits of §12 applied; over-limit files are listed apart).
 * `own`: folders that stay on this machine (isMachineEnv); what the sync once knew under them was not deleted.
 */
export function readBotDocs(home: string, profile: string, macOnly: ReadonlySet<string>): { docs: LocalDoc[]; tooBig: string[]; own: string[] } {
  const ph = nissoProfileHome(home, profile)
  const rels: string[] = []
  for (const f of DOC_FILES) if (isFile(join(ph, f))) rels.push(f)
  const own: string[] = []
  for (const d of SHARED_DIRS) rels.push(...walkFiles(join(ph, d), '', (r) => own.push(`${d}/${r}/`)).map((r) => `${d}/${r}`))
  const docs: LocalDoc[] = []
  const tooBig: string[] = []
  let total = 0
  for (const rel of rels.sort()) {
    const file = join(ph, rel)
    const size = fs.statSync(file).size
    if (size > MAX_FILE_BYTES || total + size > MAX_BOT_BYTES) {
      tooBig.push(rel)
      continue
    }
    total += size
    let content = fs.readFileSync(file)
    if (rel === 'config.yaml') content = Buffer.from(sharedConfigDoc(content.toString('utf8'), macOnly))
    docs.push({ path: docPath(profile, rel), content, sha256: sha256(content) })
  }
  return { docs, tooBig, own }
}

const LOCAL_NAMES = new Set(['.curator_state', '.DS_Store', '__pycache__'])

function walkFiles(root: string, rel: string, own: (dir: string) => void): string[] {
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(join(root, rel), { withFileTypes: true })
  } catch {
    return []
  }
  const out: string[] = []
  for (const e of entries) {
    if (LOCAL_NAMES.has(e.name) || e.name.endsWith('.sync-tmp')) continue
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) {
      if (isMachineEnv(join(root, r))) own(r)
      else out.push(...walkFiles(root, r, own))
    } else if (e.isFile()) out.push(r)
  }
  return out
}

function isFile(p: string): boolean {
  try {
    return fs.lstatSync(p).isFile()
  } catch {
    return false
  }
}

/** §9: a server that looks like it needs this Mac (suggested "only on this Mac"; the owner confirms). */
export function looksMacOnly(server: Record<string, unknown>): boolean {
  const text = [server.command, ...(Array.isArray(server.args) ? server.args : []), server.cwd].filter((x) => typeof x === 'string').join(' ')
  if (/\/Users\/|\/Applications\/|~\/Library|\bosascript\b|\bshortcuts\b/.test(text)) return true
  const url = typeof server.url === 'string' ? server.url : ''
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(url)) return true
  return /\b(calendar|contacts|notes|apple[-_ ]?(mail|music|reminders))\b/i.test(text)
}

/** §9: a bot's MCP servers as its config.yaml has them (Nisso's own app entry left out), for the placement list. */
export function readMcpServers(home: string, profile: string): { name: string; spec: Record<string, unknown> }[] {
  let text: string
  try {
    text = fs.readFileSync(join(nissoProfileHome(home, profile), 'config.yaml'), 'utf8')
  } catch {
    return []
  }
  const servers = (parseDocument(text).toJS() as { mcp_servers?: unknown } | null)?.mcp_servers
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return []
  return Object.entries(servers as Record<string, unknown>)
    .filter(([name, spec]) => !APP_MCP_KEYS.includes(name) && spec && typeof spec === 'object')
    .map(([name, spec]) => ({ name, spec: spec as Record<string, unknown> }))
}
