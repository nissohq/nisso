#!/usr/bin/env node
// Publishes an app update (29): builds the local app (sealed with Nisso's own key, scripts/seal-app.cjs), wraps it in a DMG, writes the update feed
// (latest-nisso.json) and creates the GitHub release the app's updater reads (src/main/updates/dmg-port.ts).
//
//   ENGINE_SIGNING_KEY=<key.pem> pnpm release:publish --notes notes.json [--dry-run]
//
// notes.json: { "hu": ["…"], "en": ["…"] }, what changed, shown in Settings › Updates. The version is
// package.json's: bump it (and commit) first. ENGINE_SIGNING_KEY names the ed25519 key that signs the engine packs; it signs
// the feed too, and the app takes no update without that signature. --dry-run does everything except the `gh release create`.
import { createHash, createPublicKey, verify } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const FEED_ASSET = 'latest-nisso.json'
const PLAIN_SEMVER = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/
const ASSET_NAME = /^[A-Za-z0-9._-]+\.dmg$/

/** -1 / 0 / 1; null when either is not a plain `MAJOR.MINOR.PATCH`. */
export function compareVersions(a, b) {
  const pa = PLAIN_SEMVER.exec(a)
  const pb = PLAIN_SEMVER.exec(b)
  if (!pa || !pb) return null
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i])
    if (d !== 0) return d > 0 ? 1 : -1
  }
  return 0
}

/** `--notes <file>` (required) and `--dry-run`; throws on anything else. */
export function parseArgs(argv) {
  const out = { notes: null, dryRun: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') out.dryRun = true
    else if (a === '--notes') out.notes = argv[++i] ?? null
    else if (a.startsWith('--notes=')) out.notes = a.slice('--notes='.length)
    else throw new Error(`unknown argument: ${a}`)
  }
  if (!out.notes) throw new Error('usage: publish.mjs --notes <notes.json> [--dry-run]')
  return out
}

/** `{ hu: string[], en: string[] }` with at least one line in each; trimmed, empty lines dropped. */
export function validateNotes(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('notes: expected { "hu": [...], "en": [...] }')
  const list = (k) => {
    const v = raw[k] ?? []
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new Error(`notes.${k}: expected a list of strings`)
    return v.map((x) => x.trim()).filter(Boolean)
  }
  const notes = { hu: list('hu'), en: list('en') }
  if (!notes.hu.length) throw new Error('notes.hu: at least one line is needed')
  if (!notes.en.length) throw new Error('notes.en: at least one line is needed (the GitHub release is in English)')
  return notes
}

/** The download URL of a release asset. */
export function assetUrl({ owner, repo, version, name }) {
  return `https://github.com/${owner}/${repo}/releases/download/v${version}/${encodeURIComponent(name)}`
}

/** The update feed the app reads. */
export function buildFeed({ owner, repo, version, dmgName, sha256, size, date, notes }) {
  if (!PLAIN_SEMVER.test(version)) throw new Error(`version ${version} is not a plain MAJOR.MINOR.PATCH`)
  if (!ASSET_NAME.test(dmgName)) throw new Error(`DMG name ${dmgName} has characters GitHub would rename`)
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('sha256 is not a hex digest')
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('size is not a byte count')
  return { version, url: assetUrl({ owner, repo, version, name: dmgName }), sha256, size, date, notes: validateNotes(notes) }
}

/** The text the feed signature covers; the same as feedSigningText in src/main/updates/dmg-port.ts. */
export const feedSigningText = (f) => `nisso-update-feed-v1\n${f.version}\n${f.url}\n${f.sha256}\n${f.size}\n`

/** The path in ENGINE_SIGNING_KEY; only checked to exist, the key itself is read by openssl alone. */
export function signingKey(env = process.env) {
  const p = env.ENGINE_SIGNING_KEY
  if (!p || !fs.existsSync(p)) throw new Error('ENGINE_SIGNING_KEY must name the ed25519 release key (PEM): without a signed feed no app installs the update')
  return path.resolve(p)
}

/** The public key pinned in the app, so a feed signed with any other key is never published. */
export function pinnedPublicKey() {
  const src = fs.readFileSync(new URL('../../src/main/engine/release-key.ts', import.meta.url), 'utf8')
  const m = /-----BEGIN PUBLIC KEY-----\\n([A-Za-z0-9+/=]+)\\n-----END PUBLIC KEY-----/.exec(src)
  if (!m) throw new Error('release-key.ts has no pinned public key')
  return `-----BEGIN PUBLIC KEY-----\n${m[1]}\n-----END PUBLIC KEY-----\n`
}

/** The feed plus its signature, made as the packs' (`openssl pkeyutl`, scripts/engine/build-pack.sh). */
export function signFeed(feed, keyFile, publicKeyPem, run = execFileSync) {
  const text = Buffer.from(feedSigningText(feed), 'utf8')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nisso-feed-'))
  let sig
  try {
    const file = path.join(dir, 'feed.txt')
    fs.writeFileSync(file, text)
    sig = run('openssl', ['pkeyutl', '-sign', '-inkey', keyFile, '-rawin', '-in', file])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
  if (!verify(null, text, createPublicKey(publicKeyPem), sig)) throw new Error('ENGINE_SIGNING_KEY is not the key pinned in the app; nothing published')
  return { ...feed, signature: sig.toString('base64') }
}

/** The release body on GitHub: the Hungarian lines as a list. */
/** The GitHub release page is always in English (the owner's rule for nisso-releases). */
export const releaseBody = (notes) => notes.en.map((l) => `- ${l}`).join('\n')

/** `gh release create` arguments (the release is marked latest: the feed URL is …/releases/latest/download/…). */
export function ghArgs({ owner, repo, version, dmg, feed, notes, body = releaseBody(notes) }) {
  return ['release', 'create', `v${version}`, dmg, feed, '--repo', `${owner}/${repo}`, '--title', `Nisso ${version}`, '--notes', body, '--latest']
}

/** The DMG electron-builder made for this version (`<productName>-<version>-arm64.dmg`), the newest if several. */
export function findDmg(dir, version, list = (d) => fs.readdirSync(d), mtime = (p) => fs.statSync(p).mtimeMs) {
  const hits = list(dir).filter((n) => n.endsWith('.dmg') && n.includes(`-${version}`))
  if (!hits.length) throw new Error(`no DMG for ${version} in ${dir}`)
  return path.join(dir, hits.sort((a, b) => mtime(path.join(dir, b)) - mtime(path.join(dir, a)))[0])
}

/** What main runs to build the app and its DMG. PUBLISH_BUILD turns on the guards of signed builds (pinned packs, no
 * engine test build) in electron-builder.config.cjs. */
export function buildSteps(app) {
  return [
    ['pnpm', ['dist:local'], { PUBLISH_BUILD: '1' }],
    ['npx', ['electron-builder', '--config', 'electron-builder.config.cjs', '--prepackaged', app, '--mac', 'dmg', '--arm64'], { PUBLISH_BUILD: '1', CSC_IDENTITY_AUTO_DISCOVERY: 'false' }]
  ]
}

function sha256File(p) {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex')
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const args = parseArgs(process.argv.slice(2))
  const notes = validateNotes(JSON.parse(fs.readFileSync(path.resolve(args.notes), 'utf8')))
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  if (!PLAIN_SEMVER.test(version)) throw new Error(`package.json version ${version} is not a plain MAJOR.MINOR.PATCH`)
  const identity = JSON.parse(fs.readFileSync(path.join(root, 'src', 'shared', 'identity.json'), 'utf8'))
  if (!identity.github) throw new Error('identity.json has no github { owner, repo } to publish to')
  const { owner, repo } = identity.github
  const key = signingKey()

  const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root, encoding: 'utf8' }).trim()
  if (dirty) throw new Error(`the git tree is not clean; commit first:\n${dirty}`)

  const sh = (cmd, argv, env = {}) => execFileSync(cmd, argv, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } })
  console.log(`Building Nisso ${version}…`)
  const app = path.join(root, 'release', 'mac-arm64', `${identity.productName}.app`)
  for (const [cmd, argv, env] of buildSteps(app)) sh(cmd, argv, env)

  const dmg = findDmg(path.join(root, 'release'), version)
  const unsigned = buildFeed({ owner, repo, version, dmgName: path.basename(dmg), sha256: sha256File(dmg), size: fs.statSync(dmg).size, date: new Date().toISOString(), notes })
  const feed = signFeed(unsigned, key, pinnedPublicKey())
  const feedFile = path.join(root, 'release', FEED_ASSET)
  fs.writeFileSync(feedFile, `${JSON.stringify(feed, null, 2)}\n`)
  console.log(`DMG: ${dmg}\nsha256: ${feed.sha256}\nsize: ${feed.size}\nfeed: ${feedFile}`)

  const gh = ghArgs({ owner, repo, version, dmg, feed: feedFile, notes })
  if (args.dryRun) {
    console.log(`Dry run: would run gh ${gh.map((a) => JSON.stringify(a)).join(' ')}`)
    return
  }
  sh('gh', gh)
  console.log(`Published Nisso ${version}: https://github.com/${owner}/${repo}/releases/tag/v${version}`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    main()
  } catch (e) {
    console.error(e instanceof Error ? e.message : e)
    process.exit(1)
  }
}
