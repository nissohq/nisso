// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkFolder, holdsRepo } from './folder'

let root: string
let home: string
let engineHome: string
let userData: string
let work: string
let other: string
let oldHome: string | undefined
const check = (p: string, others: string[] = [other]) => checkFolder(p, { others, engineHome, userData })
const make = (p: string) => {
  fs.mkdirSync(p, { recursive: true })
  return p
}
/** The same place in other letter cases, where the disk does not tell them apart. */
const cases = (p: string) => [p.toUpperCase(), p.toLowerCase()].filter((c) => fs.existsSync(c))

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'Sharing-Folder-')))
  home = make(join(root, 'home'))
  oldHome = process.env.HOME
  process.env.HOME = home
  for (const n of ['.ssh/keys', 'Library/Mail', '.hermes/profiles', 'Pictures']) make(join(home, n))
  userData = make(join(root, 'data', 'app'))
  engineHome = make(join(root, 'engine', 'home'))
  other = make(join(home, 'Other', 'Shared'))
  make(join(other, 'sub'))
  work = make(join(home, 'Work', 'Anna'))
})
afterEach(() => {
  if (oldHome === undefined) delete process.env.HOME
  else process.env.HOME = oldHome
  fs.rmSync(root, { recursive: true, force: true })
})

describe('checkFolder', () => {
  it('gives the real path of an ordinary folder', () => {
    expect(check(work)).toBe(work)
    fs.symlinkSync(work, join(root, 'link'))
    expect(check(join(root, 'link'))).toBe(work)
    expect(check(join(home, 'Pictures'))).toBe(join(home, 'Pictures'))
    for (const c of cases(work)) expect(check(c)).toBe(work)
  })
  it('takes a neighbour whose name only starts the same', () => {
    const n = make(join(home, 'Other', 'Shared2'))
    expect(check(n)).toBe(n)
  })
  it('refuses what is not a folder', () => {
    fs.writeFileSync(join(home, 'file'), '')
    for (const p of [join(home, 'nope'), join(home, 'file'), 'src', '', `${work}\0`]) expect(() => check(p)).toThrow('sharing.folderMissing')
  })

  const closed: [string, () => string][] = [
    ['/', () => '/'],
    ['/Users', () => '/Users'],
    ["the account's own home", () => os.userInfo().homedir],
    ['home', () => home],
    ['around home', () => root],
    ['~/.ssh', () => join(home, '.ssh')],
    ['inside ~/.ssh', () => join(home, '.ssh', 'keys')],
    ['~/Library', () => join(home, 'Library')],
    ['inside ~/Library', () => join(home, 'Library', 'Mail')],
    ['~/.hermes', () => join(home, '.hermes')],
    ['inside ~/.hermes', () => join(home, '.hermes', 'profiles')],
    ['the engine home', () => engineHome],
    ['around the engine home', () => join(root, 'engine')],
    ['userData', () => userData],
    ['around userData', () => join(root, 'data')],
    ['/Volumes', () => '/Volumes'],
    ['a mounted disk', () => '/dev'],
    ['/private', () => '/private'],
    ['/private/etc', () => '/private/etc'],
    ['the temp folder of everybody', () => '/private/tmp'],
    ["the user's temp folder itself", () => os.tmpdir()],
    ['/etc', () => '/etc'],
    ['/Library', () => '/Library'],
    ['inside /Library', () => '/Library/Preferences'],
    ['/System', () => '/System'],
    ['inside /System', () => '/System/Library'],
    ['/Applications', () => '/Applications'],
    ['/Users/Shared', () => '/Users/Shared'],
    ['a dot-folder in the home folder', () => make(join(home, '.config'))],
    ['inside one', () => make(join(home, '.claude', 'a', 'b'))]
  ]
  it.each(closed)('refuses %s, also through a link and in another letter case', (_n, get) => {
    const p = get()
    if (!fs.existsSync(p)) return // /Users, on another system
    const alias = join(root, 'alias')
    fs.symlinkSync(p, alias)
    for (const x of [p, alias, ...cases(p)]) expect(() => check(x)).toThrow('sharing.folderProtected')
  })
  it.runIf(fs.existsSync('/Volumes'))('refuses every disk that is mounted now', () => {
    for (const n of fs.readdirSync('/Volumes')) expect(() => check(join('/Volumes', n))).toThrow('sharing.folder')
  })
  it('refuses the place a dot-folder in the home folder links to', () => {
    const dots = make(join(home, 'Dots'))
    make(join(dots, 'app'))
    fs.symlinkSync(dots, join(home, '.app'))
    for (const p of [dots, join(dots, 'app')]) expect(() => check(p)).toThrow('sharing.folderProtected')
  })
  it('leaves the rest alone when a dot link leads home, nowhere or round and round', () => {
    fs.symlinkSync(home, join(home, '.home'))
    fs.symlinkSync('/', join(home, '.root'))
    fs.symlinkSync(join(home, 'nope'), join(home, '.gone'))
    fs.symlinkSync(join(home, '.loop'), join(home, '.loop'))
    expect(check(work)).toBe(work)
  })
  it('leaves a dot-folder deeper down to the owner', () => {
    const d = make(join(work, '.cache'))
    expect(check(d)).toBe(d)
  })
  it('does not let TMPDIR open the rest of /private', () => {
    const old = process.env.TMPDIR
    try {
      for (const d of ['/private', '/private/var', '/', '/private/tmp', '/private/etc']) {
        process.env.TMPDIR = d
        if (fs.existsSync('/private/etc/ssh')) expect(() => check('/private/etc/ssh')).toThrow('sharing.folderProtected')
      }
    } finally {
      if (old === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = old
    }
  })
  it('refuses them through the other door of the data volume', () => {
    for (const p of ['', '/Users', '/private', join(home, '.ssh')]) {
      const door = `/System/Volumes/Data${p}`
      if (fs.existsSync(door)) expect(() => check(door)).toThrow('sharing.folderProtected')
    }
  })

  it("refuses another share's folder, what is in it and what is around it", () => {
    const alias = join(root, 'alias')
    for (const p of [other, join(other, 'sub'), join(home, 'Other')]) {
      fs.rmSync(alias, { force: true })
      fs.symlinkSync(p, alias)
      for (const x of [p, alias, ...cases(p)]) expect(() => check(x)).toThrow('sharing.folderTaken')
    }
    fs.symlinkSync(other, join(root, 'to-other'))
    expect(() => check(join(other, 'sub'), [join(root, 'to-other')])).toThrow('sharing.folderTaken')
  })
  it("refuses the folder around another share's folder that is gone for now", () => {
    expect(() => check(join(home, 'Work'), [join(home, 'Work', 'gone', 'deep')])).toThrow('sharing.folderTaken')
    expect(check(work, [join(home, 'Work', 'gone')])).toBe(work)
  })
  it('takes the default folder', () => {
    const d = make(join(home, 'Nisso', 'shared', 'Anna'))
    expect(check(d)).toBe(d)
  })
  it('refuses a folder in a git work tree or git directory, at any depth', () => {
    const repo = make(join(home, 'Code', 'repo'))
    make(join(repo, '.git', 'objects'))
    const deep = make(join(repo, 'a', 'b', 'c', 'd'))
    const linked = make(join(home, 'Code', 'wt', 'x'))
    fs.writeFileSync(join(home, 'Code', 'wt', '.git'), 'gitdir: /elsewhere\n')
    const inGitDir = make(join(home, 'Code', 'bare.git', 'hooks'))
    const named = make(join(home, 'Code', 'Odd.GIT', 'in'))
    for (const p of [repo, deep, linked, join(repo, '.git', 'objects'), inGitDir, named]) expect(() => check(p)).toThrow('sharing.folderRepo')
  })
  it('refuses a folder that holds a repository, however deep and however written', async () => {
    const top = make(join(home, 'Holds'))
    make(join(top, 'a', 'b', 'c', 'd', 'e', 'f', '.GIT'))
    // what is below is looked through apart, without holding up the app
    expect(check(top)).toBe(top)
    await expect(holdsRepo(top)).rejects.toThrow('sharing.folderRepo')
    const bare = make(join(home, 'Holds2'))
    const b = make(join(bare, 'x', 'store'))
    fs.writeFileSync(join(b, 'HEAD'), 'ref: refs/heads/main\n')
    make(join(b, 'objects'))
    make(join(b, 'refs'))
    await expect(holdsRepo(bare)).rejects.toThrow('sharing.folderRepo')
    const head = make(join(home, 'Holds3'))
    fs.writeFileSync(join(head, 'head'), 'x')
    expect(() => check(head)).toThrow('sharing.folderRepo')
    // a link to one does not count: the jail follows no link out
    const linkOnly = make(join(home, 'Holds4'))
    fs.symlinkSync(join(home, 'Holds'), join(linkOnly, 'to'))
    expect(check(linkOnly)).toBe(linkOnly)
    await expect(holdsRepo(linkOnly)).resolves.toBeUndefined()
  })
  it('looks below a folder without holding up the app, and only so far', async () => {
    const top = make(join(home, 'Many'))
    for (let i = 0; i < 6; i++) make(join(top, `d${i}`, 'x'))
    let turns = 0
    const tick = setInterval(() => turns++, 0)
    const done = holdsRepo(top)
    expect(turns).toBe(0)
    await done
    clearInterval(tick)
    await expect(holdsRepo(top, 5)).rejects.toThrow('sharing.folderTooBig')
    await expect(holdsRepo(join(home, 'gone'))).rejects.toThrow('sharing.folderMissing')
  })
  it('refuses the folder that will hold userData', () => {
    const p = make(join(root, 'soon'))
    expect(() => checkFolder(p, { others: [], engineHome, userData: join(p, 'app') })).toThrow('sharing.folderProtected')
  })
})
