import fs from 'node:fs'
import os from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { isMap, parseDocument } from 'yaml'
import type { Engine } from '../../main/engine/types'
import { protectedEngineHomes } from '../../main/engine/paths'
import { LocalizedError } from '../../shared/i18n/errors'
import { ownProfiles } from '../../shared/sharing'

/**
 * The one engine config key a bot "with the Mac's browser" gets: the app's browser relay, reached through the tunnel.
 * The bot's terminal and files stay on the VPS: the VPS's key opens a tunnel on the Mac and no shell.
 */
export const CDP_KEY = ['browser', 'cdp_url'] as const
/** Written up to 0.4.0: a terminal on the Mac over SSH. Never written any more, only removed. */
const OLD_BACKEND = ['terminal', 'backend']
const OLD_SSH = ['terminal', 'ssh']

export interface HandsProfileOptions {
  macHost: string
  macUser: string
  keyFile: string
  /** The VPS end of the tunnel's CDP forward. */
  localCdpPort: number
  /** The relay's per-profile path, `/cdp/<secret>`. */
  cdpSecretPath: string
}

const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/
const USER = /^[a-z_][a-z0-9_.-]{0,31}$/i
const SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/
const SECRET_PATH = /^\/cdp\/[A-Za-z0-9_-]{16,128}$/
const OUR_CDP = /^http:\/\/127\.0\.0\.1:\d{1,5}\/cdp\/[A-Za-z0-9_-]{16,128}$/

function check(o: HandsProfileOptions): void {
  const portOk = Number.isInteger(o.localCdpPort) && o.localCdpPort > 0 && o.localCdpPort < 65536
  if (!HOST.test(o.macHost) || !USER.test(o.macUser) || !SAFE_PATH.test(o.keyFile) || o.keyFile.includes('..') || !portOk || !SECRET_PATH.test(o.cdpSecretPath)) {
    throw new LocalizedError('homebase.sshTarget')
  }
}

const cdpUrl = (o: HandsProfileOptions): string => `http://127.0.0.1:${o.localCdpPort}${o.cdpSecretPath}`

type Doc = ReturnType<typeof parseDocument>

/** Up to 0.4.0 the mark of a hands bot was its `ssh` terminal. */
export function oldHandsOn(configYaml: string): boolean {
  try {
    return parseDocument(configYaml).getIn(OLD_BACKEND) === 'ssh'
  } catch {
    return false
  }
}

/** Sets the browser key and takes away the old SSH terminal; comments and every other key stay. Idempotent. */
export function applyHands(configYaml: string, o: HandsProfileOptions): string {
  check(o)
  const doc = parseDocument(configYaml)
  const cleaned = dropOldTerminal(doc)
  if (!cleaned && doc.getIn([...CDP_KEY]) === cdpUrl(o)) return configYaml
  doc.setIn([...CDP_KEY], cdpUrl(o))
  return String(doc)
}

function pruneEmpty(doc: Doc, path: string[]): void {
  for (let n = path.length; n > 0; n--) {
    const p = path.slice(0, n)
    const node = doc.getIn(p, true)
    if (isMap(node) && node.items.length === 0) doc.deleteIn(p)
    else return
  }
}

function dropOldTerminal(doc: Doc): boolean {
  if (doc.getIn(OLD_BACKEND) !== 'ssh') return false
  doc.deleteIn(OLD_BACKEND)
  for (const k of ['host', 'user', 'key_file']) if (doc.hasIn([...OLD_SSH, k])) doc.deleteIn([...OLD_SSH, k])
  pruneEmpty(doc, OLD_SSH)
  return true
}

const text = (doc: Doc): string => {
  const out = String(doc)
  return out.trim() === '{}' ? '' : out
}

/** The old SSH terminal goes, the browser stays. */
export function removeOldTerminal(configYaml: string): string {
  const doc = parseDocument(configYaml)
  return dropOldTerminal(doc) ? text(doc) : configYaml
}

/** Removes only what `applyHands` set: a loopback relay url (and the old SSH terminal). */
export function removeHands(configYaml: string): string {
  const doc = parseDocument(configYaml)
  let changed = dropOldTerminal(doc)
  const cdp = doc.getIn([...CDP_KEY])
  if (typeof cdp === 'string' && OUR_CDP.test(cdp)) {
    doc.deleteIn([...CDP_KEY])
    pruneEmpty(doc, ['browser'])
    changed = true
  }
  return changed ? text(doc) : configYaml
}

function inside(p: string, base: string): boolean {
  const rel = relative(base, p)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function realish(p: string): string {
  try {
    return fs.realpathSync(p)
  } catch {
    return p
  }
}

const PROFILE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/

/**
 * The profile's `config.yaml` the hands patch may write. Only the built-in engine on a VPS (the server CLI):
 * never the external engine, never on the Mac, never under the user's own engine homes.
 */
export function handsProfileFile(
  engine: Pick<Engine, 'mode' | 'profileDir'>,
  profile: string,
  o: { platform?: NodeJS.Platform; home?: string; env?: NodeJS.ProcessEnv } = {}
): string {
  if (engine.mode !== 'builtin') throw new LocalizedError('homebase.externalRefused')
  if (!PROFILE.test(profile) || profile.includes('..')) throw new LocalizedError('homebase.protectedHome')
  if ((o.platform ?? process.platform) === 'darwin') throw new LocalizedError('homebase.protectedHome')
  const dir = realish(engine.profileDir(profile))
  const protectedDirs = protectedEngineHomes(o.home ?? os.homedir(), o.env ?? process.env).map(realish)
  if (protectedDirs.some((p) => inside(dir, p))) throw new LocalizedError('homebase.protectedHome')
  return join(dir, 'config.yaml')
}

/** Every profile of an engine home that still has the SSH terminal of 0.4.0 ('default' is the home itself). */
export function oldHandsBots(home: string): string[] {
  const names = ['default']
  try {
    for (const e of fs.readdirSync(join(home, 'profiles'), { withFileTypes: true })) if (e.isDirectory()) names.push(e.name)
  } catch {
    /* no profiles dir */
  }
  return ownProfiles(names).filter((n) => {
    const dir = n === 'default' ? home : join(home, 'profiles', n)
    try {
      return oldHandsOn(fs.readFileSync(join(dir, 'config.yaml'), 'utf8'))
    } catch {
      return false
    }
  })
}
