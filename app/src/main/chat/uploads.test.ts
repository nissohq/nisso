// @vitest-environment node
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { open } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_ATTACHED_BYTES } from '../../shared/chat'
import { MAX_STAGED, MAX_STAGED_DEVICE, MAX_UPLOAD, MIN_FREE, MIN_FREE_SMALL, UPLOAD_PIECE } from '../../shared/mobile'
import { holdStaged, isFrom, markSent, originalName, setStagingDir, stageFile, STAGING_DIR } from './staging'
import { createUploads, keepUploads, type Uploads } from './uploads'

const GB = 1024 ** 3
const HOUR = 3600_000
let dir: string
let free: number
let now: number
let uploads: Uploads

const make = (over: Partial<Parameters<typeof createUploads>[0]> = {}): Uploads => createUploads({ dir, freeBytes: () => free, now: () => now, ...over })
const body = (...parts: Uint8Array[]): Readable => Readable.from(parts.map((p) => Buffer.from(p)))
const codeOf = async (p: Promise<unknown>): Promise<string> => p.then(() => 'fine', (e) => /⟦(.+)⟧/.exec(String(e.message))?.[1] ?? String(e))
/** Every file below the staging folder. */
const left = (): string[] => (fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => fs.statSync(join(dir, f)).isFile()) : [])
const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')

beforeEach(() => {
  dir = join(fs.mkdtempSync(join(os.tmpdir(), 'uploads-')), 'staging')
  setStagingDir(dir)
  free = 100 * GB
  now = Date.now()
  uploads = make()
})
afterEach(() => {
  setStagingDir(STAGING_DIR)
  fs.rmSync(join(dir, '..'), { recursive: true, force: true })
})

describe('a file in pieces', () => {
  it('arrives byte for byte, gets its name only when it is complete, and nobody else can read it', async () => {
    const data = randomBytes(2 * UPLOAD_PIECE + 12345)
    const { id, at } = await uploads.begin('phone', { name: 'Žebřik.mov', size: data.length })
    expect(at).toBe(0)
    expect(id).toMatch(/^[0-9a-f]{32}$/)
    for (let n = 0; n < 2; n++) {
      const end = (n + 1) * UPLOAD_PIECE
      expect(await uploads.append('phone', id, n * UPLOAD_PIECE, body(data.subarray(end - UPLOAD_PIECE, end - 100), data.subarray(end - 100, end)))).toEqual({ ok: true, at: end })
      expect(left().join()).not.toContain('ebř')
    }
    const r = await uploads.append('phone', id, 2 * UPLOAD_PIECE, body(data.subarray(2 * UPLOAD_PIECE)))
    expect(r).toMatchObject({ ok: true, at: data.length })
    const path = r!.path!
    expect(originalName(path)).toBe('Žebřik.mov')
    expect(sha(fs.readFileSync(path))).toBe(sha(data))
    expect(fs.statSync(path).mode & 0o777).toBe(0o600)
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
    expect(fs.statSync(join(path, '..')).mode & 0o777).toBe(0o700)
    expect(left()).toHaveLength(1)
    // The answer with the path may be lost on its way.
    expect(uploads.at('phone', id)).toEqual({ at: data.length, path })
    expect(await uploads.append('phone', id, 2 * UPLOAD_PIECE, body(Buffer.from('late')))).toEqual({ ok: false, at: data.length, path })
    expect(sha(fs.readFileSync(path))).toBe(sha(data))
  })

  it('a piece that breaks off: `at` says what is there, and from there the file becomes right', async () => {
    const data = randomBytes(1000)
    const { id } = await uploads.begin('phone', { name: 'a.bin', size: 1000 })
    const broken = new PassThrough()
    const first = uploads.append('phone', id, 0, broken)
    broken.write(data.subarray(0, 300))
    await vi.waitFor(() => expect(uploads.at('phone', id)!.at).toBe(300))
    broken.destroy(new Error('aborted'))
    await expect(first).rejects.toThrow()
    // The same piece again: refused with the truth.
    expect(await uploads.append('phone', id, 0, body(data))).toEqual({ ok: false, at: 300 })
    const r = await uploads.append('phone', id, 300, body(data.subarray(300)))
    expect(fs.readFileSync(r!.path!).equals(data)).toBe(true)
  })

  it('a connection that went silent does not hold the file', async () => {
    uploads = make({ stallMs: 30 })
    const { id } = await uploads.begin('phone', { name: 'a', size: 10 })
    const silent = new PassThrough()
    silent.write('abc')
    await expect(uploads.append('phone', id, 0, silent)).rejects.toThrow()
    expect(silent.destroyed).toBe(true)
    expect(await uploads.append('phone', id, 3, body(Buffer.from('defghij')))).toMatchObject({ ok: true, at: 10 })
  })

  it('twice at once: one is taken, the other is told where the file is, and nothing is mixed', async () => {
    const { id } = await uploads.begin('phone', { name: 'a', size: 8 })
    const one = new PassThrough()
    const a = uploads.append('phone', id, 0, one)
    expect(await uploads.append('phone', id, 0, body(Buffer.from('BBBBBBBB')))).toEqual({ ok: false, at: 0 })
    one.end('AAAAAAAA')
    expect(fs.readFileSync((await a)!.path!, 'utf8')).toBe('AAAAAAAA')
  })

  it('more than a piece, or more than was said, is refused and cut back', async () => {
    uploads = make({ piece: 4 })
    const { id } = await uploads.begin('phone', { name: 'a', size: 6 })
    expect(await codeOf(uploads.append('phone', id, 0, body(Buffer.from('abc'), Buffer.from('de'))))).toBe('mobile.tooLarge')
    expect(uploads.at('phone', id)).toEqual({ at: 0 })
    await uploads.append('phone', id, 0, body(Buffer.from('abcd')))
    expect(await codeOf(uploads.append('phone', id, 4, body(Buffer.from('efg'))))).toBe('mobile.tooLarge')
    expect(uploads.at('phone', id)).toEqual({ at: 4 })
    expect(fs.readFileSync((await uploads.append('phone', id, 4, body(Buffer.from('ef'))))!.path!, 'utf8')).toBe('abcdef')
  })

  it('the disk fills: says so, and goes on from the last good place once there is room', async () => {
    const { id } = await uploads.begin('phone', { name: 'secret.mov', size: 9 })
    await uploads.append('phone', id, 0, body(Buffer.from('abc')))
    const probe = await open(join(dir, left()[0]), 'r')
    const proto = Object.getPrototypeOf(probe) as { write: (...a: unknown[]) => Promise<unknown> }
    await probe.close()
    const full = vi.spyOn(proto, 'write').mockRejectedValue(Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' }))
    const e = await uploads.append('phone', id, 3, body(Buffer.from('def'))).catch((x) => x)
    full.mockRestore()
    expect(e).toMatchObject({ status: 507, errorCode: 'chat.noRoomSmallFile' })
    expect(uploads.at('phone', id)).toEqual({ at: 3 })
    expect(fs.readFileSync((await uploads.append('phone', id, 3, body(Buffer.from('defghi'))))!.path!, 'utf8')).toBe('abcdefghi')
  })

  it('an error of the disk names no file', async () => {
    const { id } = await uploads.begin('phone', { name: 'secret.mov', size: 3 })
    fs.chmodSync(join(dir, left()[0], '..'), 0o500)
    const e = await uploads.append('phone', id, 0, body(Buffer.from('abc'))).catch((x) => x)
    fs.chmodSync(join(dir, left()[0], '..'), 0o700)
    expect(String(e.message)).toBe(`upload ${id}: EACCES`)
    // Complete, but without its name: an empty piece tries that again.
    expect(await uploads.append('phone', id, 3, body())).toMatchObject({ ok: true, at: 3, path: expect.stringContaining('secret.mov') })
  })
})

describe('whose it is', () => {
  it("another device's upload is not there", async () => {
    const { id } = await uploads.begin('phone', { name: 'a', size: 3 })
    expect(uploads.at('other', id)).toBeNull()
    expect(await uploads.append('other', id, 0, body(Buffer.from('abc')))).toBeNull()
    expect(await uploads.drop('other', id)).toBe(false)
    expect(uploads.at('phone', id)).toEqual({ at: 0 })
    const { path } = (await uploads.append('phone', id, 0, body(Buffer.from('abc'))))!
    expect(isFrom(path!, 'phone')).toBe(true)
    expect(isFrom(path!, 'other')).toBe(false)
  })

  it('a name never becomes a path, and a device neither', async () => {
    const { id } = await uploads.begin('../../x', { name: '../../../etc/pass\u0000wd', size: 1 })
    const { path } = (await uploads.append('../../x', id, 0, body(Buffer.from('a'))))!
    expect(path!.startsWith(dir + '/')).toBe(true)
    expect(originalName(path!)).toBe('pass-wd')
  })

  it('a very long name still fits into a folder, with its ending', async () => {
    const { id } = await uploads.begin('phone', { name: `${'视频'.repeat(200)}.mov`, size: 1 })
    expect((await uploads.append('phone', id, 0, body(Buffer.from('a'))))!.path).toMatch(/[视频]\.mov$/)
  })

  it('removed in the middle of a piece: it stops and nothing is left', async () => {
    const { id } = await uploads.begin('phone', { name: 'a', size: 10 })
    const going = new PassThrough()
    const piece = uploads.append('phone', id, 0, going)
    going.write('abc')
    await vi.waitFor(() => expect(uploads.at('phone', id)!.at).toBe(3))
    expect(await uploads.drop('phone', id)).toBe(true)
    expect(await piece).toBeNull()
    expect(going.destroyed).toBe(true)
    expect([uploads.at('phone', id), left()]).toEqual([null, []])
  })

  it('a finished one can be removed too', async () => {
    const { id } = await uploads.begin('phone', { name: 'a', size: 1 })
    await uploads.append('phone', id, 0, body(Buffer.from('a')))
    await uploads.drop('phone', id)
    expect(left()).toEqual([])
  })

  it('a device that goes takes all of its own along, also what just begins, and nothing else', async () => {
    const mine = await uploads.begin('phone', { name: 'a', size: 10 })
    const done = await uploads.begin('phone', { name: 'b', size: 1 })
    await uploads.append('phone', done.id, 0, body(Buffer.from('b')))
    const others = await uploads.begin('other', { name: 'c', size: 10 })
    const going = new PassThrough()
    const piece = uploads.append('phone', mine.id, 0, going)
    const late = uploads.begin('phone', { name: 'd', size: 1 }).then(() => 'begun', () => 'refused')
    await uploads.dropDevice('phone')
    expect(await piece).toBeNull()
    expect(await late).toBe('refused')
    expect([uploads.at('phone', mine.id), uploads.at('phone', done.id), uploads.at('other', others.id)]).toEqual([null, null, { at: 0 }])
    expect(left()).toHaveLength(1)
  })
})

describe('what is refused before anything is sent', () => {
  it('too big, empty, or no size at all', async () => {
    for (const [size, code] of [[MAX_UPLOAD + 1, 'chat.fileOver'], [0, 'common.emptyFile'], [-1, 'mobile.badRequest'], [1.5, 'mobile.badRequest'], ['9', 'mobile.badRequest'], [undefined, 'mobile.badRequest']] as const) {
      expect(await codeOf(uploads.begin('phone', { name: 'a', size })), String(size)).toBe(code)
    }
    expect(await codeOf(uploads.begin('phone', { name: 'a', size: MAX_UPLOAD }))).toBe('fine')
  })

  it('when less than 5 GB would stay free, with what is still to come of the others', async () => {
    const big = MAX_ATTACHED_BYTES + 1
    free = MIN_FREE + 2 * big
    expect(await codeOf(uploads.begin('phone', { name: 'a', size: 2 * big + 1 }))).toBe('chat.noRoomFile')
    await uploads.begin('phone', { name: 'a', size: big })
    expect(await codeOf(uploads.begin('other', { name: 'a', size: big + 1 }))).toBe('chat.noRoomFile')
    expect(await codeOf(uploads.begin('other', { name: 'a', size: big }))).toBe('fine')
    // A small one needs less.
    free = MIN_FREE_SMALL + 2 * big + 10
    expect(await codeOf(uploads.begin('third', { name: 'a', size: 11 }))).toBe('chat.noRoomSmallFile')
    expect(await codeOf(uploads.begin('third', { name: 'a', size: 10 }))).toBe('fine')
  })

  it('a fourth open one of a device, also when they begin at once; a finished one is not open', async () => {
    const all = await Promise.allSettled([1, 2, 3, 4].map(() => uploads.begin('phone', { name: 'a', size: 1 })))
    expect(all.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'rejected'])
    expect(await codeOf(uploads.begin('phone', { name: 'a', size: 1 }))).toBe('chat.tooManyFiles')
    expect(await codeOf(uploads.begin('other', { name: 'a', size: 1 }))).toBe('fine')
    await uploads.append('phone', (all[0] as PromiseFulfilledResult<{ id: string }>).value.id, 0, body(Buffer.from('a')))
    expect(await codeOf(uploads.begin('phone', { name: 'a', size: 1 }))).toBe('fine')
  })

  it('what was left behind does not keep a phone out: after 40 minutes without a piece it makes room', async () => {
    const old = await uploads.begin('phone', { name: 'a', size: 1 })
    for (let i = 0; i < 2; i++) await uploads.begin('phone', { name: 'a', size: 1 })
    now += 41 * 60_000
    expect(await codeOf(uploads.begin('phone', { name: 'a', size: 1 }))).toBe('fine')
    expect(uploads.at('phone', old.id)).toBeNull()
    expect(left()).toHaveLength(1)
  })

  it('more than 4 GB of a device or 8 GB on the machine, open and finished together', async () => {
    const sparse = (device: string, size: number) => uploads.begin(device, { name: 'a', size }).then(async ({ id }) => {
      // Finished, without writing gigabytes.
      const file = left().find((f) => f.includes(id))!
      fs.truncateSync(join(dir, file), size)
      fs.renameSync(join(dir, file), join(dir, file, '..', `${randomBytes(6).toString('hex')}-a`))
      await uploads.drop(device, id)
    })
    expect([MAX_STAGED_DEVICE, MAX_STAGED]).toEqual([4 * GB, 8 * GB])
    await sparse('phone', 2 * GB)
    await uploads.begin('phone', { name: 'a', size: 2 * GB })
    expect(await codeOf(uploads.begin('phone', { name: 'a', size: 1 }))).toBe('chat.tooMuchWaiting')
    await sparse('other', 2 * GB)
    await uploads.begin('other', { name: 'a', size: 2 * GB })
    expect(await codeOf(uploads.begin('third', { name: 'a', size: 1 }))).toBe('chat.tooMuchWaiting')
  })
})

describe('what was sent or left behind does not keep a phone out', () => {
  /** A finished file of so many (sparse) bytes that nobody touched for so long. */
  async function finished(device: string, size: number, hours = 0): Promise<{ id: string; path: string }> {
    const { id } = await uploads.begin(device, { name: 'a.mov', size: 1 })
    const path = (await uploads.append(device, id, 0, body(Buffer.from('a'))))!.path!
    fs.truncateSync(path, size)
    age(path, hours)
    return { id, path }
  }
  const age = (path: string, hours: number): void => fs.utimesSync(path, (now - hours * HOUR) / 1000, (now - hours * HOUR) / 1000)
  const there = (...files: { path: string }[]): boolean[] => files.map((f) => fs.existsSync(f.path))
  const ask = (device: string, size: number): Promise<string> => codeOf(uploads.begin(device, { name: 'b', size }))

  it('what others only announced counts for 40 minutes after its last piece, then only what is there of it', async () => {
    for (const d of ['one', 'two']) for (let i = 0; i < 2; i++) await uploads.begin(d, { name: 'a', size: 2 * GB })
    expect(await ask('third', 1)).toBe('chat.tooMuchWaiting')
    now += 39 * 60_000
    expect(await ask('third', 1)).toBe('chat.tooMuchWaiting')
    now += 2 * 60_000
    expect(await ask('third', 2 * GB)).toBe('fine')
  })

  it('one that goes on after such a break has to fit in again', async () => {
    const { id } = await uploads.begin('one', { name: 'a', size: 2 * GB })
    await uploads.append('one', id, 0, body(Buffer.from('abc')))
    now += 41 * 60_000
    for (const d of ['two', 'three']) for (let i = 0; i < 2; i++) await uploads.begin(d, { name: 'a', size: 2 * GB - 10 })
    expect(await codeOf(uploads.append('one', id, 3, body(Buffer.from('def'))))).toBe('chat.tooMuchWaiting')
    expect(uploads.at('one', id)).toEqual({ at: 3 })
    now += 41 * 60_000
    expect(await uploads.append('one', id, 3, body(Buffer.from('def')))).toEqual({ ok: true, at: 6 })
  })

  it("its own oldest finished ones make room, once they were left alone for an hour; another's do not", async () => {
    const fresh = await finished('phone', GB, 0.9)
    const old = await finished('phone', GB, 2)
    const oldest = await finished('phone', GB, 3)
    const other = await finished('other', GB, 5.9)
    expect(await ask('phone', 2 * GB)).toBe('fine')
    expect(there(oldest, old, fresh, other)).toEqual([false, true, true, true])
  })

  it('nothing is deleted when that would not be enough', async () => {
    const files = [await finished('phone', 3 * GB, 0.5), await finished('phone', GB / 2, 2), await finished('other', GB, 9)]
    expect(await ask('phone', 2 * GB)).toBe('chat.tooMuchWaiting')
    expect(there(...files)).toEqual([true, true, true])
    // What others have is not touched for a limit that is the device's own, not even what was given up.
    const part = { path: join(files[2].path, '..', `${'0'.repeat(32)}.part`) }
    fs.writeFileSync(part.path, 'x')
    expect(await ask('phone', GB)).toBe('fine')
    expect(there(...files, part)).toEqual([true, false, true, true])
  })

  it("then those of others go that nobody touched for six hours, the Mac's own and those that came as bytes as well", async () => {
    const mine = await finished('phone', GB, 2)
    const six = await finished('other', 3 * GB, 7)
    const five = await finished('third', 3 * GB, 5)
    const bytes = await stageFile(new Uint8Array(1), 'x', dir, { freeBytes: () => free })
    age(bytes.path, 20)
    expect(await ask('phone', GB - 1)).toBe('fine')
    expect(there(mine, bytes, six, five)).toEqual([true, true, true, true])
    expect(await ask('phone', 10)).toBe('fine')
    expect(there(mine, bytes, six, five)).toEqual([false, true, true, true])
    expect(await ask('phone', 2 * GB)).toBe('fine')
    expect(there(bytes, six, five)).toEqual([false, false, true])
  })

  it('the same when it is the disk that is full', async () => {
    const mine = await finished('phone', 10, 2)
    const other = await finished('other', 10, 7)
    const left = (): number => MIN_FREE_SMALL + 5 + there(mine, other).filter((x) => !x).length * 10
    uploads = make({ freeBytes: left })
    expect(await ask('phone', 26)).toBe('chat.noRoomSmallFile')
    expect(there(mine, other)).toEqual([true, true])
    expect(await ask('phone', 15)).toBe('fine')
    expect(there(mine, other)).toEqual([false, true])
  })

  it('where deleting gives no room back, as with clones, only one file goes for it', async () => {
    const files = [await finished('phone', GB, 3), await finished('phone', GB, 2), await finished('other', GB, 9)]
    free = MIN_FREE_SMALL
    expect(await ask('phone', 10)).toBe('chat.noRoomSmallFile')
    expect(there(...files)).toEqual([false, true, true])
  })

  it('one that goes on in the last minute keeps its place while its piece is written', async () => {
    const { id } = await uploads.begin('one', { name: 'a', size: 1000 })
    await uploads.append('one', id, 0, body(Buffer.alloc(400, 'a')))
    now += 40 * 60_000 - 1000
    const piece = new PassThrough()
    const going = uploads.append('one', id, 400, piece)
    piece.write(Buffer.alloc(100, 'b'))
    await vi.waitFor(() => expect(uploads.at('one', id)!.at).toBe(500))
    now += 60_000
    free = MIN_FREE_SMALL + 700
    expect(await ask('two', 1000)).toBe('chat.noRoomSmallFile')
    piece.end(Buffer.alloc(500, 'c'))
    expect(fs.statSync((await going)!.path!).size).toBe(1000)
  })

  it('an unfinished one that was given up goes first, whoever it is of', async () => {
    const { id } = await uploads.begin('other', { name: 'a', size: 2 * GB })
    fs.truncateSync(join(dir, left()[0]), 2 * GB - 1)
    const mine = await finished('phone', 2 * GB, 3)
    for (let i = 0; i < 2; i++) await finished('third', 2 * GB, 1)
    now += 41 * 60_000
    expect(await ask('phone', 10)).toBe('fine')
    expect(there(mine)).toEqual([true])
    expect(await uploads.append('other', id, 0, body(Buffer.from('a')))).toBeNull()
  })

  it('a file that a message is being sent with never goes; it counts as touched then', async () => {
    const one = await finished('phone', 2 * GB, 9)
    const two = await finished('phone', GB, 8)
    const free = await finished('phone', GB / 2, 20)
    const release = holdStaged([one.path, two.path])
    age(one.path, 9)
    expect(await ask('phone', 1.5 * GB)).toBe('chat.tooMuchWaiting')
    expect(there(free)).toEqual([true])
    await uploads.drop('phone', free.id)
    age(one.path, 30)
    await uploads.sweep()
    expect(await codeOf(uploads.drop('phone', one.id))).toBe('chat.fileSending')
    expect(there(one, two)).toEqual([true, true])
    await release()
    expect(there(one, two)).toEqual([true, true])
    await uploads.sweep()
    expect(there(one, two)).toEqual([false, true])
    await uploads.begin('phone', { name: 'a', size: 2 * GB })
    // Sent just now, it is not yet what was left behind.
    expect(await ask('phone', GB + 1)).toBe('chat.tooMuchWaiting')
    expect(await uploads.drop('phone', two.id)).toBe(true)
    expect(there(two)).toEqual([false])
  })

  it('three that the phone left behind do not lock it out: after a minute the one silent longest ends for the new one', async () => {
    const ids: string[] = []
    for (let i = 0; i < 3; i++) {
      ids.push((await uploads.begin('phone', { name: 'a', size: 10 })).id)
      now += 1000
    }
    const others = await uploads.begin('other', { name: 'a', size: 10 })
    now += 50_000
    expect(await ask('phone', 1)).toBe('chat.tooManyFiles')
    // The first goes on; the second has a piece under way.
    await uploads.append('phone', ids[0], 0, body(Buffer.from('abc')))
    const going = new PassThrough()
    const piece = uploads.append('phone', ids[1], 0, going)
    going.write('abc')
    await vi.waitFor(() => expect(uploads.at('phone', ids[1])!.at).toBe(3))
    now += 59_000
    expect(await ask('phone', 1)).toBe('fine')
    expect(ids.map((id) => uploads.at('phone', id)?.at)).toEqual([3, 3, undefined])
    expect(uploads.at('other', others.id)).toEqual({ at: 0 })
    expect(await ask('phone', 1)).toBe('chat.tooManyFiles')
    going.end('defghij')
    expect(await piece).toMatchObject({ ok: true, at: 10 })
  })

  it('two big ones left behind: the same at the limit of room, but none goes in vain', async () => {
    const a = await uploads.begin('phone', { name: 'a', size: 2 * GB })
    now += 1000
    const b = await uploads.begin('phone', { name: 'b', size: 2 * GB })
    now += 50_000
    expect(await ask('phone', GB)).toBe('chat.tooMuchWaiting')
    now += 11_000
    expect(await ask('phone', GB)).toBe('fine')
    expect([uploads.at('phone', a.id), uploads.at('phone', b.id)]).toEqual([null, { at: 0 }])
    now += 61_000
    // All of the disk that they could give back is not enough.
    free = MIN_FREE - 2 * GB
    expect(await ask('phone', GB)).toBe('chat.noRoomFile')
    expect(uploads.at('phone', b.id)).toEqual({ at: 0 })
  })

  it('a file that went out with a message stays when its phone takes it off, also after a restart, until a day is over', async () => {
    const one = await finished('phone', 1)
    markSent([one.path])
    expect(await uploads.drop('phone', one.id)).toBe(true)
    expect(there(one)).toEqual([true])
    uploads = make()
    expect(await uploads.drop('phone', one.id)).toBe(true)
    expect(there(one)).toEqual([true])
    age(one.path, 25)
    await uploads.sweep()
    expect(there(one)).toEqual([false])
  })

  it('sent files do not wait to be sent: they count for the machine, not for their device', async () => {
    const files = [await finished('phone', 2 * GB), await finished('phone', 2 * GB)]
    expect(await ask('phone', 2 * GB)).toBe('chat.tooMuchWaiting')
    markSent(files.map((f) => f.path))
    expect(await ask('phone', 2 * GB)).toBe('fine')
    expect(await ask('other', 2 * GB)).toBe('fine')
    expect(await ask('third', 1)).toBe('chat.tooMuchWaiting')
    expect(there(...files)).toEqual([true, true])
  })

  it('a device that goes while its message is being sent: its file goes after that', async () => {
    const one = await finished('phone', 1)
    const two = await finished('phone', 1)
    const release = holdStaged([one.path])
    await uploads.dropDevice('phone')
    expect(there(one, two)).toEqual([true, false])
    await release()
    expect(left()).toEqual([])
  })
})

describe('a restart, and what nobody fetched', () => {
  it('a finished file can still be removed, by its own device only', async () => {
    const { id } = await uploads.begin('phone', { name: 'b', size: 1 })
    await uploads.append('phone', id, 0, body(Buffer.from('b')))
    uploads = make()
    expect(await uploads.drop('other', id)).toBe(false)
    expect(await uploads.drop('phone', '0'.repeat(32))).toBe(false)
    expect(left()).toHaveLength(1)
    expect(await uploads.drop('phone', id)).toBe(true)
    expect([left(), await uploads.drop('phone', id)]).toEqual([[], false])
  })

  it('a finished file called .part is no unfinished one', async () => {
    const { id } = await uploads.begin('phone', { name: 'film.mkv.part', size: 1 })
    const { path } = (await uploads.append('phone', id, 0, body(Buffer.from('b'))))!
    fs.truncateSync(path!, MAX_STAGED_DEVICE)
    expect(await codeOf(uploads.begin('phone', { name: 'a', size: 1 }))).toBe('chat.tooMuchWaiting')
    uploads = make()
    await uploads.drop('phone', '0'.repeat(32))
    await uploads.begin('other', { name: 'a', size: 1 })
    expect(fs.existsSync(path!)).toBe(true)
  })

  it('the files of a device that was revoked while nothing ran are gone, those of the others stay', async () => {
    const send = async (device: string) => uploads.append(device, (await uploads.begin(device, { name: 'a', size: 1 })).id, 0, body(Buffer.from('a')))
    await send('gone')
    const { path } = (await send('phone'))!
    const bytes = await stageFile(new Uint8Array(1), 'x', dir, { freeBytes: () => free })
    const kept = keepUploads({ on: vi.fn(), off: vi.fn(), list: () => [{ id: 'phone' }] }, { freeBytes: () => free })
    await kept.begin('phone', { name: 'b', size: 1 })
    kept.stop()
    expect([left().length, fs.existsSync(path!), fs.existsSync(bytes.path)]).toEqual([3, true, true])
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('d-'))).toHaveLength(1)
  })

  it('the phone is told to begin again, and the pieces are gone; what was complete can still be sent', async () => {
    const { id } = await uploads.begin('phone', { name: 'a', size: 10 })
    await uploads.append('phone', id, 0, body(Buffer.from('abc')))
    const done = await uploads.begin('phone', { name: 'b', size: 1 })
    const { path } = (await uploads.append('phone', done.id, 0, body(Buffer.from('b'))))!
    uploads = make()
    expect(uploads.at('phone', id)).toBeNull()
    expect(await uploads.append('phone', id, 3, body(Buffer.from('defghij')))).toBeNull()
    await vi.waitFor(() => expect(left()).toHaveLength(1))
    expect([fs.existsSync(path!), isFrom(path!, 'phone'), isFrom(path!, 'other')]).toEqual([true, true, false])
  })

  it('goes after a day', async () => {
    const { id } = await uploads.begin('phone', { name: 'a', size: 10 })
    const done = await uploads.begin('phone', { name: 'b', size: 1 })
    await uploads.append('phone', done.id, 0, body(Buffer.from('b')))
    now += 23 * HOUR
    await uploads.sweep()
    expect(left()).toHaveLength(2)
    now += 2 * HOUR
    await uploads.sweep()
    expect(left()).toEqual([])
    expect([uploads.at('phone', id), uploads.at('phone', done.id)]).toEqual([null, null])
    expect(await uploads.append('phone', id, 0, body(Buffer.from('abc')))).toBeNull()
  })
})
