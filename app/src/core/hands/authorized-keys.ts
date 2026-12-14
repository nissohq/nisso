import { HANDS_BACKUP_SUFFIX, HANDS_KEY_MARKER } from '../../shared/legacy-names'
import fs from 'node:fs'
import { dirname } from 'node:path'
import { LocalizedError } from '../../shared/i18n/errors'

/**
 * The Mac's `authorized_keys` line that lets the VPS use the Mac's hands (spec §5).
 * Every function takes the file path; the real `~/.ssh/authorized_keys` is only ever
 * the default of the Task 13 IPC handler (`defaultAuthorizedKeysPath`), never a test.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const FROM = 'from="100.64.0.0/10,fd7a:115c:a1e0::/48"'
const MARKER = HANDS_KEY_MARKER
const COMMENT = /^[A-Za-z0-9._@:+-]{1,128}$/
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/
const ED25519_PREFIX = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32])])

/** The backup written before every edit. */
export const BACKUP_SUFFIX = HANDS_BACKUP_SUFFIX

const bad = (): LocalizedError => new LocalizedError('homebase.badHandsKey')

/**
 * The `ssh-ed25519 AAAA…` pair of a public key. A single plain comment after it is
 * allowed (and dropped); options, other key types, quotes, control characters or
 * anything else make it throw `homebase.badHandsKey`.
 */
export function parseEd25519(publicKey: string): string {
  const s = publicKey.trim()
  // eslint-disable-next-line no-control-regex
  if (!s || /[\x00-\x1f\x7f"]/.test(s)) throw bad()
  const parts = s.split(/ +/)
  if (parts.length < 2 || parts.length > 3) throw bad()
  const [type, blob, comment] = parts
  if (type !== 'ssh-ed25519' || !BASE64.test(blob)) throw bad()
  if (comment !== undefined && !COMMENT.test(comment)) throw bad()
  const raw = Buffer.from(blob, 'base64')
  if (raw.length !== ED25519_PREFIX.length + 32 || !raw.subarray(0, ED25519_PREFIX.length).equals(ED25519_PREFIX)) throw bad()
  return `${type} ${blob}`
}

function checkHomeId(homeId: string): void {
  if (!UUID.test(homeId)) throw bad()
}

function checkPort(p: number): void {
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw bad()
}

/**
 * A tunnel and nothing else: one loopback forward to the browser relay, from the tailnet only. No shell, no terminal, no
 * sftp (`restrict` without `pty`, and a forced command that does nothing): whoever holds the VPS cannot run anything on
 * the Mac with this key. `restrict` + `port-forwarding` would allow `-R` too, so `permitlisten` names one dead loopback
 * port (I2): no reverse listener the Mac's own bots could reach.
 */
export const NO_LISTEN = 'permitlisten="127.0.0.1:1"'
const NO_COMMAND = 'command="/usr/bin/false"'
export function handsLine(o: { publicKey: string; homeId: string; cdpPort: number }): string {
  checkHomeId(o.homeId)
  checkPort(o.cdpPort)
  const key = parseEd25519(o.publicKey)
  return `${FROM},restrict,port-forwarding,permitopen="127.0.0.1:${o.cdpPort}",${NO_LISTEN},${NO_COMMAND} ${key} ${MARKER}${o.homeId}`
}

const esc = (t: string): string => t.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
const PORT = 'permitopen="127\\.0\\.0\\.1:(\\d{1,5})"'
const TAIL = `(ssh-ed25519 [A-Za-z0-9+/]+={0,2}) ${esc(MARKER)}([0-9a-fA-F-]{36})$`
const OURS = new RegExp(`^${esc(FROM)},restrict,port-forwarding,${PORT},${esc(NO_LISTEN)},${esc(NO_COMMAND)} ${TAIL}`)
/** The line up to 0.4.0: it also let the VPS open a shell on the Mac. */
const WITH_SHELL = new RegExp(`^${esc(FROM)},restrict,pty,port-forwarding,${PORT},${PORT},${esc(NO_LISTEN)} ${TAIL}`)

/** The home id of a line `handsLine` produced; throws for anything else. */
function homeIdOf(line: string): string {
  const m = OURS.exec(line)
  if (!m) throw bad()
  // Rebuilding the line validates every part again (ports, key blob, uuid).
  if (handsLine({ publicKey: m[2], homeId: m[3], cdpPort: Number(m[1]) }) !== line) throw bad()
  return m[3]
}

const isOurs = (l: string, homeId: string): boolean => l.endsWith(` ${MARKER}${homeId}`) && !l.trimStart().startsWith('#')

function readLines(file: string): { text: string; lines: string[] } | null {
  if (!fs.existsSync(file)) return null
  const text = fs.readFileSync(file, 'utf8')
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return { text, lines }
}

/** Backup, then temp file (0600) + rename in the same dir; a failure leaves the original bytes. */
function writeAtomic(link: string, before: string | null, text: string): void {
  // A symlinked authorized_keys (dotfile managers) is edited where it points, so the link stays a link.
  const file = fs.existsSync(link) && fs.lstatSync(link).isSymbolicLink() ? fs.realpathSync(link) : link
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  if (before !== null) {
    // The first backup is the pre-app original: later edits never overwrite it.
    const bak = `${link}${BACKUP_SUFFIX}`
    if (!fs.existsSync(bak)) {
      fs.writeFileSync(bak, before, { mode: 0o600 })
      fs.chmodSync(bak, 0o600)
    }
  }
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 })
    fs.chmodSync(tmp, 0o600)
    fs.renameSync(tmp, file)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

/**
 * Adds our line (idempotent). A different line for the same home (a rotated key)
 * is replaced; every other line stays byte for byte.
 */
export function addHandsLine(file: string, line: string): { changed: boolean } {
  const homeId = homeIdOf(line)
  const cur = readLines(file)
  if (!cur) {
    writeAtomic(file, null, `${line}\n`)
    return { changed: true }
  }
  const others = cur.lines.filter((l) => !isOurs(l, homeId))
  if (others.length === cur.lines.length - 1 && cur.lines.includes(line)) return { changed: false }
  writeAtomic(file, cur.text, `${[...others, line].join('\n')}\n`)
  return { changed: true }
}

/**
 * App start: a line written up to 0.4.0 (it allowed a shell) becomes the tunnel-only line, with the same key and browser
 * port. No line of ours, or one in another form: nothing is touched.
 */
export function upgradeHandsLine(file: string, homeId: string): { changed: boolean } {
  checkHomeId(homeId)
  const old = readLines(file)?.lines.find((l) => isOurs(l, homeId) && WITH_SHELL.test(l))
  if (!old) return { changed: false }
  const m = WITH_SHELL.exec(old) as RegExpExecArray
  return addHandsLine(file, handsLine({ publicKey: m[3], homeId: m[4], cdpPort: Number(m[1]) }))
}

/** Removes only lines ending in the marker and this home id. */
export function removeHandsLine(file: string, homeId: string): { changed: boolean } {
  checkHomeId(homeId)
  const cur = readLines(file)
  if (!cur) return { changed: false }
  const kept = cur.lines.filter((l) => !isOurs(l, homeId))
  if (kept.length === cur.lines.length) return { changed: false }
  writeAtomic(file, cur.text, kept.length ? `${kept.join('\n')}\n` : '')
  return { changed: true }
}
