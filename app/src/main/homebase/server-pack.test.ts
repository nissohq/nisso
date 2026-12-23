// @vitest-environment node
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { decodeError } from '../../shared/i18n/errors'
import { fakeFetch, isolateHome, tempUserData } from '../engine/fixtures'
import { ensureServerPack, serverPackFileName, SERVER_PACK_DIR } from './server-pack'

const URL_X64 = 'https://github.com/nissohq/nisso-releases/releases/download/server-v0.23.6-1/server-linux-x64.tar.zst'
const BYTES = Buffer.alloc(5000, 7)
const SHA = createHash('sha256').update(BYTES).digest('hex')

function keys() {
  const k = generateKeyPairSync('ed25519')
  return {
    pem: k.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    sig: (sha: string) => sign(null, Buffer.from(sha, 'hex'), k.privateKey).toString('base64')
  }
}

const REF = { url: URL_X64, sha256: SHA, size: BYTES.length, coreId: 'e-0.23.6-0.9.1-core-2' }

describe('server pack download (spec 30 §1: not in the DMG)', () => {
  let ud: string
  beforeEach(() => {
    isolateHome()
    ud = tempUserData()
  })

  it('downloads, checks sha256 and the release signature, and leaves only the pack and its .sig in the pushed dir', async () => {
    const k = keys()
    const { fetch, calls } = fakeFetch({ [URL_X64]: BYTES, [`${URL_X64}.sig`]: k.sig(SHA) })
    const seen: number[] = []
    const r = await ensureServerPack({ userData: ud, ref: REF, fetch, publicKey: k.pem, onProgress: (n) => seen.push(n) })
    expect(r).toEqual({ dir: join(ud, 'homebase', SERVER_PACK_DIR, SHA), file: 'server-linux-x64.tar.zst' })
    expect(fs.readdirSync(r.dir).sort()).toEqual(['server-linux-x64.tar.zst', 'server-linux-x64.tar.zst.sig'])
    expect(fs.readFileSync(join(r.dir, r.file)).equals(BYTES)).toBe(true)
    expect(seen.at(-1)).toBe(BYTES.length)
    expect(calls.map((c) => c.url)).toEqual([URL_X64, `${URL_X64}.sig`])
    // A second call reuses the verified file: no network.
    await ensureServerPack({ userData: ud, ref: REF, fetch, publicKey: k.pem })
    expect(calls).toHaveLength(2)
  })

  it('resumes an interrupted download from its .part', async () => {
    const k = keys()
    const files = { [URL_X64]: BYTES, [`${URL_X64}.sig`]: k.sig(SHA) }
    const first = fakeFetch(files, { cutAfter: 2048 })
    const err = await ensureServerPack({ userData: ud, ref: REF, fetch: first.fetch, publicKey: k.pem }).catch((e) => e)
    expect(decodeError(err)?.code).toBe('engine.downloadFailed')
    const second = fakeFetch(files)
    const r = await ensureServerPack({ userData: ud, ref: REF, fetch: second.fetch, publicKey: k.pem })
    expect(second.calls[0].range).toMatch(/^bytes=\d+-$/)
    expect(fs.readFileSync(join(r.dir, r.file)).equals(BYTES)).toBe(true)
    expect(fs.readdirSync(r.dir)).not.toContain('server-linux-x64.tar.zst.part')
  })

  it('a pack that does not match the pinned sha256 is deleted (engine.packChecksum)', async () => {
    const k = keys()
    const other = Buffer.alloc(BYTES.length, 9)
    const { fetch } = fakeFetch({ [URL_X64]: other, [`${URL_X64}.sig`]: k.sig(createHash('sha256').update(other).digest('hex')) })
    const err = await ensureServerPack({ userData: ud, ref: REF, fetch, publicKey: k.pem }).catch((e) => e)
    expect(decodeError(err)?.code).toBe('engine.packChecksum')
    expect(fs.existsSync(join(ud, 'homebase', SERVER_PACK_DIR, SHA))).toBe(false)
  })

  it('a signature by another key is refused and fetched again next time (engine.packSignature)', async () => {
    const good = keys()
    const bad = keys()
    const first = fakeFetch({ [URL_X64]: BYTES, [`${URL_X64}.sig`]: bad.sig(SHA) })
    const err = await ensureServerPack({ userData: ud, ref: REF, fetch: first.fetch, publicKey: good.pem }).catch((e) => e)
    expect(decodeError(err)?.code).toBe('engine.packSignature')
    const second = fakeFetch({ [URL_X64]: BYTES, [`${URL_X64}.sig`]: good.sig(SHA) })
    await ensureServerPack({ userData: ud, ref: REF, fetch: second.fetch, publicKey: good.pem })
    // The pack itself matched the pin: only the signature was fetched again.
    expect(second.calls.map((c) => c.url)).toEqual([`${URL_X64}.sig`])
  })

  it('no release key: refused before any download (engine.noReleaseKey)', async () => {
    const { fetch, calls } = fakeFetch({})
    const err = await ensureServerPack({ userData: ud, ref: REF, fetch, publicKey: null }).catch((e) => e)
    expect(decodeError(err)?.code).toBe('engine.noReleaseKey')
    expect(calls).toHaveLength(0)
  })

  it('a new pin drops the previous pin\'s download', async () => {
    const k = keys()
    const old = join(ud, 'homebase', SERVER_PACK_DIR, 'f'.repeat(64))
    fs.mkdirSync(old, { recursive: true })
    fs.writeFileSync(join(old, 'server-linux-x64.tar.zst'), 'old')
    const { fetch } = fakeFetch({ [URL_X64]: BYTES, [`${URL_X64}.sig`]: k.sig(SHA) })
    await ensureServerPack({ userData: ud, ref: REF, fetch, publicKey: k.pem })
    expect(fs.readdirSync(join(ud, 'homebase', SERVER_PACK_DIR))).toEqual([SHA])
  })

  it('the file name comes from the pinned url and must be a plain pack name', () => {
    expect(serverPackFileName({ url: URL_X64 })).toBe('server-linux-x64.tar.zst')
    expect(serverPackFileName({ url: 'https://x.invalid/engine-linux-x64-memory.tar.xz' })).toBe('engine-linux-x64-memory.tar.xz')
    for (const url of ['https://x.invalid/', 'https://x.invalid/a.tar.gz', 'https://x.invalid/..%2Fevil.tar.zst', 'https://x.invalid/.hidden.tar.zst']) {
      expect(() => serverPackFileName({ url })).toThrow(/engine\.lockInvalid/)
    }
  })
})
