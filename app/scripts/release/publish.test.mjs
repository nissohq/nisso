// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { assetUrl, buildFeed, buildSteps, compareVersions, feedSigningText, findDmg, ghArgs, parseArgs, pinnedPublicKey, releaseBody, signFeed, signingKey, validateNotes } from './publish.mjs'
import { feedSigningText as appSigningText, parseFeed, verifyFeed } from '../../src/main/updates/dmg-port'
import { PINNED_RELEASE_PUBLIC_KEY } from '../../src/main/engine/release-key'
import { compareVersions as appCompare } from '../../src/shared/updates'

const SHA = 'ab'.repeat(32)
const NOTES = { hu: ['Faster start', ' '], en: ['Faster start'] }
const base = { owner: 'nissohq', repo: 'nisso-releases', version: '0.1.1', dmgName: 'Nisso-0.1.1-arm64.dmg', sha256: SHA, size: 123456, date: '2026-12-12T10:00:00.000Z', notes: NOTES }

describe('release publish', () => {
  it('the feed points at the release asset and passes the app’s own feed check', () => {
    const feed = buildFeed(base)
    expect(feed).toEqual({
      version: '0.1.1',
      url: 'https://github.com/nissohq/nisso-releases/releases/download/v0.1.1/Nisso-0.1.1-arm64.dmg',
      sha256: SHA,
      size: 123456,
      date: '2026-12-12T10:00:00.000Z',
      notes: { hu: ['Faster start'], en: ['Faster start'] }
    })
    expect(parseFeed(JSON.parse(JSON.stringify(feed)), { owner: 'nissohq', repo: 'nisso-releases' })).toMatchObject({ version: '0.1.1', url: feed.url, sha256: SHA, size: 123456, notes: feed.notes })
  })

  it('refuses a bad version, asset name, digest or size', () => {
    expect(() => buildFeed({ ...base, version: '0.1.1-beta' })).toThrow(/version/)
    expect(() => buildFeed({ ...base, dmgName: 'Nisso 0.1.1.dmg' })).toThrow(/DMG name/)
    expect(() => buildFeed({ ...base, sha256: 'xyz' })).toThrow(/sha256/)
    expect(() => buildFeed({ ...base, size: 0 })).toThrow(/size/)
  })

  it('version compare matches the app’s', () => {
    const pairs = [['0.1.1', '0.1.0'], ['0.1.0', '0.1.0'], ['0.1.0', '0.2.0'], ['1.0.0', '0.99.99'], ['0.10.0', '0.9.0'], ['1.0', '1.0.0'], ['1.0.0-beta', '1.0.0']]
    for (const [a, b] of pairs) expect(compareVersions(a, b), `${a} vs ${b}`).toBe(appCompare(a, b))
    expect(compareVersions('0.10.0', '0.9.0')).toBe(1)
    expect(compareVersions('1.0', '1.0.0')).toBeNull()
  })

  it('notes need Hungarian lines; both lists are string lists', () => {
    expect(validateNotes({ hu: [' a ', ''], en: [' b'] })).toEqual({ hu: ['a'], en: ['b'] })
    expect(() => validateNotes({ hu: ['a'], en: undefined })).toThrow(/en/)
    expect(() => validateNotes({ hu: [], en: ['x'] })).toThrow(/hu/)
    expect(() => validateNotes({ hu: ['a'], en: [1] })).toThrow(/en/)
    expect(() => validateNotes([])).toThrow()
  })

  it('arguments: --notes is required, --dry-run is optional, nothing else', () => {
    expect(parseArgs(['--notes', 'n.json'])).toEqual({ notes: 'n.json', dryRun: false })
    expect(parseArgs(['--dry-run', '--notes=n.json'])).toEqual({ notes: 'n.json', dryRun: true })
    expect(() => parseArgs([])).toThrow(/usage/)
    expect(() => parseArgs(['--notes', 'n.json', '--force'])).toThrow(/unknown/)
  })

  it('gh creates the tagged release with the DMG and the feed, marked latest', () => {
    expect(ghArgs({ owner: 'o', repo: 'r', version: '0.1.1', dmg: '/x/Nisso-0.1.1-arm64.dmg', feed: '/x/latest-nisso.json', notes: { hu: ['x'], en: ['a', 'b'] } })).toEqual([
      'release', 'create', 'v0.1.1', '/x/Nisso-0.1.1-arm64.dmg', '/x/latest-nisso.json', '--repo', 'o/r', '--title', 'Nisso 0.1.1', '--notes', '- a\n- b', '--latest'
    ])
    expect(releaseBody({ hu: ['for hu'], en: ['x'] })).toBe('- x')
    expect(assetUrl({ owner: 'o', repo: 'r', version: '1.0.0', name: 'N-1.0.0.dmg' })).toBe('https://github.com/o/r/releases/download/v1.0.0/N-1.0.0.dmg')
  })

  it('every build step runs electron-builder with the publish guards on', () => {
    const steps = buildSteps('/r/Nisso.app')
    expect(steps.map(([cmd, argv]) => [cmd, argv[0]])).toEqual([['pnpm', 'dist:local'], ['npx', 'electron-builder']])
    for (const [, , env] of steps) expect(env.PUBLISH_BUILD).toBe('1')
  })

  it('finds the newest DMG of this version', () => {
    const files = { 'Nisso-0.1.1-arm64.dmg': 2, 'Nisso-0.1.0-arm64.dmg': 9, 'old-0.1.1.dmg': 1, 'Nisso-0.1.1-arm64.dmg.blockmap': 5 }
    expect(findDmg('/r', '0.1.1', () => Object.keys(files), (p) => files[p.slice(3)])).toBe('/r/Nisso-0.1.1-arm64.dmg')
    expect(() => findDmg('/r', '0.2.0', () => Object.keys(files), () => 0)).toThrow(/no DMG/)
  })
})

/** `openssl pkeyutl -rawin` needs OpenSSL 3 (macOS's LibreSSL has none); the pack scripts need it too. */
const openssl3 = (() => {
  try {
    return /^OpenSSL 3/.test(execFileSync('openssl', ['version'], { encoding: 'utf8' }))
  } catch {
    return false
  }
})()

describe('feed signature', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nisso-publish-'))
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))
  // Throwaway keys: the real one is never read by a test.
  const keys = generateKeyPairSync('ed25519')
  const pub = keys.publicKey.export({ type: 'spki', format: 'pem' })
  const keyFile = path.join(dir, 'throwaway.pem')
  fs.writeFileSync(keyFile, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  const bySelf = (_cmd, argv) => sign(null, fs.readFileSync(argv[argv.indexOf('-in') + 1]), keys.privateKey)

  it('signs the same text the app checks', () => {
    expect(feedSigningText(buildFeed(base))).toBe(appSigningText(buildFeed(base)))
  })

  it('the pinned public key is the app’s own', () => {
    expect(pinnedPublicKey()).toBe(PINNED_RELEASE_PUBLIC_KEY)
  })

  it('adds a signature the app accepts and keeps every other field for older apps', () => {
    const calls = []
    const feed = signFeed(buildFeed(base), keyFile, pub, (cmd, argv) => (calls.push([cmd, ...argv]), bySelf(cmd, argv)))
    expect(calls[0].slice(0, 6)).toEqual(['openssl', 'pkeyutl', '-sign', '-inkey', keyFile, '-rawin'])
    const { signature, ...rest } = feed
    expect(rest).toEqual(buildFeed(base))
    expect(signature).toMatch(/^[A-Za-z0-9+/]{86}==$/)
    expect(verifyFeed(parseFeed(feed, { owner: base.owner, repo: base.repo }), pub)).toBe(true)
  })

  it.runIf(openssl3)('signs with the real openssl, as the engine packs are signed', () => {
    const feed = signFeed(buildFeed(base), keyFile, pub)
    expect(verifyFeed(parseFeed(feed, { owner: base.owner, repo: base.repo }), pub)).toBe(true)
  })

  it('refuses a key that is not the pinned key’s pair: no installed app would accept that update', () => {
    const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' })
    expect(() => signFeed(buildFeed(base), keyFile, other, bySelf)).toThrow(/pinned/)
  })

  it('needs ENGINE_SIGNING_KEY to name a file', () => {
    expect(signingKey({ ENGINE_SIGNING_KEY: keyFile })).toBe(keyFile)
    for (const env of [{}, { ENGINE_SIGNING_KEY: '' }, { ENGINE_SIGNING_KEY: path.join(dir, 'none.pem') }]) expect(() => signingKey(env)).toThrow(/ENGINE_SIGNING_KEY/)
  })
})
