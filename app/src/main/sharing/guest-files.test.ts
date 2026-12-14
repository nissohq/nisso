// @vitest-environment node
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanName, isUpload, openFile, receive, saveUpload } from './guest-files'

let root: string
let folder: string
let outside: string
const put = (p: string, text: string) => fs.writeFileSync(p, text)
const text = (p: string) => fs.readFileSync(p, 'utf8')
/** What a guest would get. */
const read = (path: string): string | null => {
  const f = openFile(folder, path)
  if (!f) return null
  const b = Buffer.alloc(f.size)
  fs.readSync(f.fd, b)
  fs.closeSync(f.fd)
  return b.toString()
}
async function* chunks(...all: string[]) {
  for (const c of all) yield Buffer.from(c)
}
const save = async (name: string, body = 'x') => {
  const fd = (await receive(chunks(body), 1000))!
  try {
    return saveUpload(folder, fd, name)
  } finally {
    fs.closeSync(fd)
  }
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'guest-files-')))
  folder = join(root, 'shared')
  outside = join(root, 'shared-not')
  fs.mkdirSync(join(folder, 'sub'), { recursive: true })
  fs.mkdirSync(outside)
  put(join(folder, 'a.txt'), 'A')
  put(join(folder, 'sub', 'b.txt'), 'B')
  put(join(outside, 'secret'), 'SECRET')
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

describe.runIf(process.platform === 'darwin')('reading', () => {
  it('gives files of the folder, by a path from it or an absolute one', () => {
    expect([read('a.txt'), read('sub/b.txt'), read('./sub//b.txt'), read(join(folder, 'sub/b.txt'))]).toEqual(['A', 'B', 'B', 'B'])
    expect(openFile(folder, 'sub/b.txt')).toMatchObject({ size: 1, name: 'b.txt' })
  })
  it('a name with accents, however they are written', () => {
    put(join(folder, 'árvíztűrő.txt'.normalize('NFC')), 'Á')
    expect([read('árvíztűrő.txt'.normalize('NFD')), read(join(folder, 'árvíztűrő.txt'.normalize('NFD')))]).toEqual(['Á', 'Á'])
  })
  it.each(['', '.', '/', 'nope', 'sub', 'a.txt/', 'a.txt/x', '..', '../shared-not/secret', 'sub/../a.txt', 'sub/../../shared-not/secret', 'a.txt\0'])('nothing for %j', (p) => {
    expect(read(p)).toBe(p === 'a.txt/' ? 'A' : null)
  })
  it('nothing for an absolute path outside, also one that begins like the folder', () => {
    expect([read(join(outside, 'secret')), read('/etc/hosts'), read(folder), read(`${folder}/../shared-not/secret`)]).toEqual([null, null, null, null])
  })
  it('no link is followed: to a file, to a folder, within the folder either', () => {
    fs.symlinkSync(join(outside, 'secret'), join(folder, 'file'))
    fs.symlinkSync(outside, join(folder, 'dir'))
    fs.symlinkSync('a.txt', join(folder, 'inner'))
    expect([read('file'), read('dir/secret'), read('inner')]).toEqual([null, null, null])
  })
  it('nor one that the folder itself, or one above it, became', () => {
    fs.renameSync(folder, join(root, 'moved'))
    fs.symlinkSync(join(root, 'moved'), folder)
    expect(read('a.txt')).toBeNull()
    fs.rmSync(folder)
    expect(read('a.txt')).toBeNull()
  })
  it('nor one that is swapped in just before it is opened', () => {
    const open = fs.openSync
    vi.spyOn(fs, 'openSync').mockImplementation((...a: Parameters<typeof open>) => {
      fs.renameSync(join(folder, 'sub'), join(folder, 'old'))
      fs.symlinkSync(outside, join(folder, 'sub'))
      put(join(outside, 'b.txt'), 'SECRET')
      return open(...a)
    })
    expect(read('sub/b.txt')).toBeNull()
  })
  it('no FIFO, and it does not wait for one', () => {
    execFileSync('/usr/bin/mkfifo', [join(folder, 'fifo')])
    const t = Date.now()
    expect(read('fifo')).toBeNull()
    expect(Date.now() - t).toBeLessThan(1000)
  })
})

describe('names', () => {
  it.each([
    ['kép.png', 'kép.png'],
    ['/etc/passwd', 'passwd'],
    ['..', 'file'],
    ['../../.ssh/authorized_keys', 'authorized_keys'],
    ['C:\\dir\\x.txt', 'x.txt'],
    ['.zshrc', 'zshrc'],
    ['', 'file'],
    ['a\nb\0c\u2028d\u202ee.txt', 'abcde.txt'],
    ['@file:x', '_file_x'],
    ['x @diff.txt', 'x _diff.txt']
  ])('%j is %j', (from, to) => expect(cleanName(from)).toBe(to))
  it.each(['AGENTS.md', 'agents.MD', 'AGENT\u017f.md', 'AGENTS.override.md', '.hermes.md', 'HERMES.md', 'Claude.md', 'HEAD', 'x/AGENTS\u200d.md', 'mise.toml', '.mise.toml', 'mise.local.toml', 'GEMINI.md', 'CLAUDE.local.md', 'mise.dev.toml', '.mise.ci.toml', 'MISE.x.TOML'])(
    'the owner\'s bots or git do not obey one that is sent: %j', (name) => {
      expect(cleanName(name)).toMatch(/^_/)
      expect(cleanName(cleanName(name))).toBe(cleanName(name))
    })
  it('a long one is cut and keeps its ending, and the cut one is as it should be', () => {
    const name = cleanName(`${'ű'.repeat(300)}.pdf`)
    expect(name).toMatch(/^ű+\.pdf$/)
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(200)
    expect(cleanName(name)).toBe(name)
  })
})

describe.runIf(process.platform === 'darwin')('an upload', () => {
  it('lands in feltoltes, never over another file', async () => {
    expect(await save('név.pdf', '1')).toBe('feltoltes/név.pdf')
    expect(await save('név.pdf', '2')).toBe('feltoltes/név (2).pdf')
    expect(await save('NÉV.pdf', '3')).toMatch(/\(2\)|\(3\)/) // on a disk that takes them for the same
    expect(text(join(folder, 'feltoltes/név.pdf'))).toBe('1')
    expect(text(join(folder, 'feltoltes/név (2).pdf'))).toBe('2')
  })
  it('may be empty, or come in pieces', async () => {
    expect(await save('0', '')).toBe('feltoltes/0')
    const fd = (await receive(chunks('a', 'b', 'c'), 3))!
    saveUpload(folder, fd, 'abc')
    fs.closeSync(fd)
    expect([text(join(folder, 'feltoltes/0')), text(join(folder, 'feltoltes/abc'))]).toEqual(['', 'abc'])
  })
  it('that is too big is given up as soon as it is', async () => {
    let asked = 0
    async function* endless() {
      for (;;) yield Buffer.alloc(++asked && 10)
    }
    expect(await receive(endless(), 25)).toBeNull()
    expect(asked).toBe(3)
  })
  it('does not go through a link: feltoltes, the folder, or the file', async () => {
    fs.symlinkSync(outside, join(folder, 'feltoltes'))
    expect(await save('x.txt')).toBeNull()
    fs.rmSync(join(folder, 'feltoltes'))
    fs.mkdirSync(join(folder, 'feltoltes'))
    fs.symlinkSync(join(outside, 'made'), join(folder, 'feltoltes/x.txt'))
    expect(await save('x.txt')).toBe('feltoltes/x (2).txt')
    fs.renameSync(folder, join(root, 'moved'))
    fs.symlinkSync(outside, folder)
    expect(await save('x.txt')).toBeNull()
    expect(fs.readdirSync(outside)).toEqual(['secret'])
  })
  it('nor through one swapped in after feltoltes was made', async () => {
    const mkdir = fs.mkdirSync
    vi.spyOn(fs, 'mkdirSync').mockImplementation(((...a: Parameters<typeof mkdir>) => {
      mkdir(...a)
      fs.rmdirSync(join(folder, 'feltoltes'))
      fs.symlinkSync(outside, join(folder, 'feltoltes'))
    }) as typeof mkdir)
    expect(await save('x.txt')).toBeNull()
    expect(fs.readdirSync(outside)).toEqual(['secret'])
  })
  it('that cannot be written to the end leaves nothing, and takes nothing else along', async () => {
    await save('x.txt', 'kept')
    const write = fs.writeSync
    let n = 0
    const full = vi.spyOn(fs, 'writeSync').mockImplementation(((...a: any[]) => {
      if (++n > 1) throw new Error('ENOSPC')
      return (write as any)(...a)
    }) as any)
    await expect(save('x.txt', 'new')).rejects.toThrow('ENOSPC')
    full.mockRestore()
    expect(fs.readdirSync(join(folder, 'feltoltes'))).toEqual(['x.txt'])
    // While it is copied the folder is swapped for a link to another one.
    fs.writeFileSync(join(outside, 'y.txt'), 'theirs')
    n = 0
    vi.spyOn(fs, 'writeSync').mockImplementation(((...a: any[]) => {
      if (++n === 1) return (write as any)(...a)
      fs.renameSync(join(folder, 'feltoltes'), join(folder, 'moved'))
      fs.symlinkSync(outside, join(folder, 'feltoltes'))
      throw new Error('ENOSPC')
    }) as any)
    await expect(save('y.txt', 'new')).rejects.toThrow('ENOSPC')
    expect(text(join(outside, 'y.txt'))).toBe('theirs')
  })
  it('a feltoltes that is a file, and a folder that is gone', async () => {
    put(join(folder, 'feltoltes'), '')
    expect(await save('x')).toBeNull()
    fs.rmSync(folder, { recursive: true })
    expect(await save('x')).toBeNull()
    expect(fs.existsSync(folder)).toBe(false)
  })
  it('leaves nothing in the temporary folder', async () => {
    const before = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('nisso-upload-'))
    await save('x')
    async function* broken() {
      yield Buffer.from('x')
      throw new Error('gone')
    }
    await expect(receive(broken(), 10)).rejects.toThrow('gone')
    expect(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('nisso-upload-'))).toEqual(before)
  })
  it('is known again by its name, and nothing else is', async () => {
    await save('x.txt')
    fs.symlinkSync('x.txt', join(folder, 'feltoltes/link'))
    expect(isUpload(folder, 'feltoltes/x.txt')).toBe(true)
    for (const n of ['x.txt', 'a.txt', 'feltoltes/', 'feltoltes', 'feltoltes/nope', 'feltoltes/../a.txt', 'feltoltes/link', join(folder, 'feltoltes/x.txt'), '/feltoltes/x.txt', 'feltoltes//x.txt', 'feltoltes/x.txt\n@diff']) {
      expect([n, isUpload(folder, n)]).toEqual([n, false])
    }
  })
})
