// @vitest-environment node
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_ATTACHED_BYTES } from '../../shared/chat'
import { MAX_STAGED, MAX_UPLOAD, MIN_FREE, MIN_FREE_SMALL } from '../../shared/mobile'
import { dataUrl, dropStaged, forgetStaged, holdStaged, isFrom, markSent, originalName, safeName, setStagingDir, stageFile, stageFromPath, STAGING_DIR, sweepOld } from './staging'

let dir: string
/** Where the owner's files are. */
let home: string
beforeEach(async () => {
  setStagingDir((dir = await mkdtemp(join(tmpdir(), 'stage-'))))
  home = await mkdtemp(join(tmpdir(), 'stage-home-'))
})
afterEach(() => {
  vi.restoreAllMocks()
  setStagingDir(STAGING_DIR)
  for (const d of [dir, home]) fs.rmSync(d, { recursive: true, force: true })
})

it('keeps the picked file on this machine with its own name (md included)', async () => {
  const r = await stageFile(new TextEncoder().encode('# Notes\n'), 'notes.md', dir)
  expect(r.size).toBe(8)
  expect(r.path.startsWith(dir)).toBe(true)
  expect(originalName(r.path)).toBe('notes.md')
  expect(await readFile(r.path, 'utf8')).toBe('# Notes\n')
})

it('refuses an empty file and strips path parts from the name', async () => {
  await expect(stageFile(new Uint8Array(), 'x.md', join(tmpdir(), 'stage-x'))).rejects.toThrow('⟦common.emptyFile⟧{}')
  expect(safeName('../../etc/passwd')).toBe('passwd')
  expect(safeName('')).toBe('attachment')
})

it('builds a typed data URL for the gateway', () => {
  expect(dataUrl(new TextEncoder().encode('hi'), 'a.md')).toBe('data:text/markdown;base64,aGk=')
})

it('a file of this machine is copied from where it is, however old it is, and is ours alone', async () => {
  const src = join(home, 'My video.mov')
  fs.writeFileSync(src, 'film', { mode: 0o644 })
  fs.utimesSync(src, 1000, 1000)
  const copy = vi.spyOn(fs.promises, 'copyFile')
  const r = await stageFromPath(src)
  expect(copy).toHaveBeenCalledWith(src, r.path, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL)
  expect([r.size, originalName(r.path), fs.readFileSync(r.path, 'utf8'), fs.statSync(r.path).mode & 0o777]).toEqual([4, 'My video.mov', 'film', 0o600])
  // As old as its source it would be swept at once.
  await stageFile(new Uint8Array([1]), 'x')
  await new Promise((done) => setTimeout(done, 50))
  expect(fs.existsSync(r.path)).toBe(true)
  // Nobody but this machine's own window may send it.
  expect(isFrom(r.path, 'phone')).toBe(false)
})

it('takes a plain file only, with a size that fits', async () => {
  const file = (name: string, size: number) => {
    fs.writeFileSync(join(home, name), '')
    fs.truncateSync(join(home, name), size)
    return join(home, name)
  }
  execFileSync('mkfifo', [join(home, 'pipe')])
  for (const p of [home, '/dev/null', join(home, 'pipe')]) await expect(stageFromPath(p), p).rejects.toThrow('⟦chat.notPlainFile⟧')
  await expect(stageFromPath(join(home, 'gone'))).rejects.toThrow('⟦chat.fileGone⟧')
  await expect(stageFromPath(file('empty', 0))).rejects.toThrow('⟦common.emptyFile⟧')
  await expect(stageFromPath(file('big', MAX_UPLOAD + 1))).rejects.toThrow('⟦chat.fileOver⟧{"gb":2}')
  const big = MAX_ATTACHED_BYTES + 1
  await expect(stageFromPath(file('large', big), { freeBytes: () => MIN_FREE + big - 1 })).rejects.toThrow('⟦chat.noRoomFile⟧{"gb":5}')
  expect(fs.existsSync(join(dir, 'here')) ? fs.readdirSync(join(dir, 'here')) : []).toEqual([])
})

it('a file that changes while it is copied is not taken', async () => {
  const src = join(home, 'a.txt')
  fs.writeFileSync(src, 'one')
  const real = fs.promises.copyFile
  vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (...a) => {
    await real(...a)
    fs.writeFileSync(src, 'another')
  })
  await expect(stageFromPath(src)).rejects.toThrow('⟦chat.fileChanged⟧')
  expect(fs.readdirSync(join(dir, 'here'))).toEqual([])
})

it('from a phone come only its own files and those that came as bytes', async () => {
  const { path } = await stageFile(new Uint8Array([1]), 'a.txt')
  expect(isFrom(path, 'phone')).toBe(true)
  for (const p of ['/etc/passwd', dir, join(dir, 'plain.txt'), `${dir}/x/../${path.slice(dir.length + 1)}`, `${dir}/../${path.slice(dir.length + 1)}`, `${path}/..`, join(dir, 'd-0123456789abcdef', '0123456789ab-a'), join(dir, 'd-0123456789abcdef', `${'0'.repeat(32)}.part`), ''])
    expect(isFrom(p, 'phone'), p).toBe(false)
})

it('deletes what is staged and nothing else', async () => {
  const { path } = await stageFile(new Uint8Array([1]), 'a.txt')
  const own = join(dir, '..', `own-${process.pid}.txt`)
  fs.writeFileSync(own, 'x')
  await dropStaged(path)
  await dropStaged(own)
  await dropStaged(`${dir}/../own-${process.pid}.txt`)
  expect([fs.existsSync(path), fs.existsSync(own)]).toEqual([false, true])
  fs.rmSync(own)
})

it('several at once: each counts those that are still being copied', async () => {
  const src = join(home, 'a.mov')
  fs.writeFileSync(src, '0123456789')
  let go = (): void => undefined
  const gate = new Promise<void>((r) => (go = r))
  const real = fs.promises.copyFile
  vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (...a) => {
    await gate
    await real(...a)
  })
  // Room for two of them.
  let refused = 0
  const all = [1, 2, 3, 4].map(() => stageFromPath(src, { freeBytes: () => MIN_FREE_SMALL + 25 }).then(() => 'taken', (e) => (refused++, e.errorCode)))
  await vi.waitFor(() => expect(refused).toBe(2))
  await expect(stageFile(new Uint8Array(6), 'b', dir, { freeBytes: () => MIN_FREE_SMALL + 25 })).rejects.toThrow('⟦chat.noRoomSmallFile⟧')
  go()
  expect((await Promise.all(all)).sort()).toEqual(['chat.noRoomSmallFile', 'chat.noRoomSmallFile', 'taken', 'taken'])
})

it('what comes as bytes has the same limits', async () => {
  await expect(stageFile(new Uint8Array(10), 'a', dir, { freeBytes: () => MIN_FREE_SMALL + 9 })).rejects.toThrow('⟦chat.noRoomSmallFile⟧{"mb":200}')
  const { path } = await stageFile(new Uint8Array(1), 'a', dir)
  fs.truncateSync(path, MAX_STAGED)
  await expect(stageFile(new Uint8Array(1), 'b', dir)).rejects.toThrow('⟦chat.tooMuchWaiting⟧')
  expect(fs.readdirSync(dir)).toHaveLength(1)
  // Nobody touched it for six hours.
  const then = Date.now() / 1000 - 7 * 3600
  fs.utimesSync(path, then, then)
  await stageFile(new Uint8Array(1), 'b', dir)
  expect(fs.existsSync(path)).toBe(false)
})

it('what is being copied is not swept, though it may be as old as its source for a moment', async () => {
  const src = join(home, 'a.txt')
  fs.writeFileSync(src, 'one')
  const real = fs.promises.copyFile
  vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, mode) => {
    await real(from, to, mode)
    fs.utimesSync(to, 1000, 1000)
    await sweepOld(dir)
  })
  expect(fs.existsSync((await stageFromPath(src)).path)).toBe(true)
})

it('a small file is taken also on a nearly full disk: only a big one needs 5 GB', async () => {
  const freeBytes = (): number => MIN_FREE_SMALL + MAX_ATTACHED_BYTES
  const src = join(home, 'shot.png')
  fs.writeFileSync(src, '')
  fs.truncateSync(src, MAX_ATTACHED_BYTES)
  expect((await stageFromPath(src, { freeBytes })).size).toBe(MAX_ATTACHED_BYTES)
  expect((await stageFile(new Uint8Array(10), 'shot.png', dir, { freeBytes })).size).toBe(10)
})

it('a file that went out with a message is not deleted on request, also after a restart; before that it is', async () => {
  const { path } = await stageFile(new Uint8Array([1]), 'a.txt')
  const own = join(home, 'own.txt')
  fs.writeFileSync(own, 'x', { mode: 0o600 })
  markSent([path, own, join(dir, '0123456789ab-gone')])
  expect(fs.statSync(own).mode & 0o777).toBe(0o600)
  vi.resetModules()
  const again = await import('./staging')
  again.setStagingDir(dir)
  await again.forgetStaged(path)
  await forgetStaged(path)
  expect(fs.existsSync(path)).toBe(true)
  // The engine has its own copy.
  await dropStaged(path)
  expect(fs.existsSync(path)).toBe(false)

  const two = (await stageFile(new Uint8Array([1]), 'b.txt')).path
  const release = holdStaged([two])
  await forgetStaged(two)
  await release()
  expect(fs.existsSync(two)).toBe(true)
  await forgetStaged(two)
  expect(fs.existsSync(two)).toBe(false)
})

it.each(['EACCES', 'EPERM'])('a file that the system does not let us read (%s): a sentence without the path', async (code) => {
  const src = join(home, 'secret.mov')
  fs.writeFileSync(src, 'film')
  const no = () => Promise.reject(Object.assign(new Error(`${code}: permission denied, copyfile '${src}'`), { code }))
  vi.spyOn(fs.promises, 'copyFile').mockImplementation(no)
  const e = await stageFromPath(src).catch((x) => x)
  expect(e.message).toBe('⟦chat.fileNoAccess⟧{}')
  fs.chmodSync(home, 0o000)
  const look = await stageFromPath(src).catch((x) => x)
  fs.chmodSync(home, 0o700)
  expect(look.message).toBe('⟦chat.fileNoAccess⟧{}')
})

it('any other trouble with the file names no path either', async () => {
  const src = join(home, 'secret.mov')
  fs.writeFileSync(src, 'film')
  vi.spyOn(fs.promises, 'copyFile').mockRejectedValue(Object.assign(new Error(`EIO: i/o error, copyfile '${src}'`), { code: 'EIO' }))
  await expect(stageFromPath(src)).rejects.toThrow(/^⟦chat.fileUnreadable⟧\{\}$/)
})
