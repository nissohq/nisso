// @vitest-environment node
import fs from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isolateHome, snapshotTree, tempUserData } from '../engine/fixtures'
import { builtinLayout, type BuiltinLayout } from '../engine/paths'
import { isCredentialFile, writeSkills } from './write-skills'

let layout: BuiltinLayout
let stage: string
let profile: string
let log: ReturnType<typeof vi.spyOn>
const put = (root: string, files: Record<string, string>) => {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(dirname(join(root, rel)), { recursive: true })
    fs.writeFileSync(join(root, rel), text)
  }
}
const staged = (files: Record<string, string>) => put(join(stage, 'skills'), files)
const here = (rel: string) => join(profile, 'skills', rel)
const read = (rel: string) => fs.readFileSync(here(rel), 'utf8')
let renames: Record<string, string>
const write = async (chosen: string[], keys = false) => {
  const { renames: names, ...report } = await writeSkills(stage, profile, chosen, keys, layout)
  renames = names
  return report
}

beforeEach(() => {
  isolateHome()
  layout = builtinLayout(tempUserData())
  stage = join(layout.importDir, 'run', 'dev')
  profile = join(layout.home, 'profiles', 'dev-nisso')
  fs.mkdirSync(join(stage, 'skills'), { recursive: true })
  fs.mkdirSync(profile, { recursive: true })
  log = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

describe('writeSkills', () => {
  it('copies the chosen ones only, with every file and what can be run', async () => {
    staged({ 'web/notes/SKILL.md': '# N', 'web/notes/scripts/run.sh': 'echo', 'other/SKILL.md': 'x' })
    fs.chmodSync(join(stage, 'skills/web/notes/scripts/run.sh'), 0o755)
    expect(await write(['web/notes'])).toEqual({ done: 1, skipped: [] })
    expect([read('web/notes/SKILL.md'), read('web/notes/scripts/run.sh')]).toEqual(['# N', 'echo'])
    expect(fs.statSync(here('web/notes/scripts/run.sh')).mode & 0o777).toBe(0o700)
    expect(fs.existsSync(here('other'))).toBe(false)
    expect(fs.readdirSync(stage)).toEqual(['skills'])
  })

  it('same content is reported as exists', async () => {
    staged({ 'a/SKILL.md': '# A' })
    put(join(profile, 'skills'), { 'a/SKILL.md': '# A', 'a/__pycache__/x.pyc': '1' })
    expect(await write(['a'])).toEqual({ done: 0, skipped: [{ name: 'a', reason: 'exists' }] })
  })

  it('a chosen one that is not in the stage ships with the engine: exists', async () => {
    expect(await write(['bundled/one'])).toEqual({ done: 0, skipped: [{ name: 'bundled/one', reason: 'exists' }] })
  })

  it('different content arrives as <name>-imported', async () => {
    staged({ 'web/a/SKILL.md': '# old' })
    put(join(profile, 'skills'), { 'web/a/SKILL.md': '# mine' })
    expect(await write(['web/a'])).toEqual({ done: 1, skipped: [], warnings: [{ name: 'web/a', code: 'renamed', detail: 'a-imported' }] })
    expect([read('web/a/SKILL.md'), read('web/a-imported/SKILL.md')]).toEqual(['# mine', '# old'])
  })

  it('a second run does not add -imported-2', async () => {
    staged({ 'a/SKILL.md': '# old', 'b/SKILL.md': '# b', 'b/.env': 'K=1' })
    put(join(profile, 'skills'), { 'a/SKILL.md': '# mine' })
    await write(['a', 'b'])
    const before = snapshotTree(profile)
    expect(await write(['a', 'b'])).toEqual({ done: 0, skipped: [{ name: 'a', reason: 'exists' }, { name: 'b', reason: 'exists' }, { name: 'b', reason: 'needsKeys', missing: ['.env'] }], warnings: [{ name: 'a', code: 'renamed', detail: 'a-imported' }] })
    expect(snapshotTree(profile)).toEqual(before)
    put(join(profile, 'skills'), { 'a-imported/SKILL.md': '# edited here' })
    expect((await write(['a'])).skipped).toEqual([{ name: 'a', reason: 'exists' }])
    expect(fs.readdirSync(here('')).sort()).toEqual(['a', 'a-imported', 'b'])
  })

  it('.env is left out without keys and reported needsKeys', async () => {
    staged({ 'a/SKILL.md': '# A', 'a/.env': 'TOKEN=s3cret', 'a/conf/credentials.json': '{}', 'a/.env.example': 'TOKEN=', 'a/keywords.json': '[]' })
    fs.symlinkSync('../.env', join(stage, 'skills/a/conf/settings'))
    expect(await write(['a'])).toEqual({ done: 1, skipped: [{ name: 'a', reason: 'needsKeys', missing: ['.env', 'conf/credentials.json', 'conf/settings'] }] })
    expect(Object.keys(snapshotTree(here('a'))).sort()).toEqual(['.env.example', 'SKILL.md', 'conf', 'keywords.json'])
  })

  it('keys ticked later bring the missing files, and never replace one', async () => {
    staged({ 'a/SKILL.md': '# A', 'a/.env': 'TOKEN=old', 'a/.netrc': 'n' })
    await write(['a'])
    put(here('a'), { '.env': 'TOKEN=mine' })
    expect(await write(['a'], true)).toEqual({ done: 1, skipped: [] })
    expect([read('a/.env'), read('a/.netrc')]).toEqual(['TOKEN=mine', 'n'])
    expect(fs.statSync(here('a/.netrc')).mode & 0o777).toBe(0o600)
    expect(await write(['a'], true)).toEqual({ done: 0, skipped: [{ name: 'a', reason: 'exists' }] })
  })

  it('a symlink out of the skill is not followed', async () => {
    fs.writeFileSync(join(layout.root, 'outside.txt'), 'secret')
    staged({ 'a/SKILL.md': '# A' })
    fs.symlinkSync(join(layout.root, 'outside.txt'), join(stage, 'skills/a/out.txt'))
    expect(await write(['a'])).toEqual({ done: 1, skipped: [{ name: 'a/out.txt', reason: 'unreadable' }] })
    expect(fs.readdirSync(here('a'))).toEqual(['SKILL.md'])
  })

  it('a link loop ends', async () => {
    staged({ 'a/SKILL.md': '# A', 'a/sub/x.md': 'x' })
    fs.symlinkSync('..', join(stage, 'skills/a/sub/loop'))
    expect(await write(['a'])).toEqual({ done: 1, skipped: [] })
    expect(fs.readlinkSync(here('a/sub/loop'))).toBe('..')
    expect((await write(['a'])).skipped).toEqual([{ name: 'a', reason: 'exists' }])
  })

  it('a skill inside a chosen one came with it', async () => {
    staged({ 'a/SKILL.md': '# A', 'a/b/SKILL.md': '# B' })
    expect(await write(['a/b', 'a'])).toEqual({ done: 2, skipped: [] })
    expect(await write(['a/b', 'a'])).toEqual({ done: 0, skipped: [{ name: 'a', reason: 'exists' }, { name: 'a/b', reason: 'exists' }] })
  })

  it('a changed skill inside one that ships with the engine comes on its own', async () => {
    staged({ 'a/b/SKILL.md': '# changed' })
    put(join(profile, 'skills'), { 'a/SKILL.md': '# shipped', 'a/b/SKILL.md': '# shipped b' })
    expect(await write(['a', 'a/b'])).toMatchObject({ done: 1, skipped: [{ name: 'a', reason: 'exists' }] })
    expect(read('a/b-imported/SKILL.md')).toBe('# changed')
    expect(fs.readdirSync(here(''))).toEqual(['a'])
  })

  // --- two skills of one name: the engine loads neither of them by it

  const skill = (name: string, body = '') => `---\nname: ${name}\ndescription: d\n---\n${body}`
  const mine = (files: Record<string, string>) => put(join(profile, 'skills'), files)
  const backup = (rel: string) => fs.readFileSync(join(profile, 'skills.before-import', rel), 'utf8')
  /** Files and their hash as the engine's own `sync_skills` wrote it, at the pinned version. */
  const STOCK = { 'SKILL.md': '---\nname: notes\n---\nv1', 'a/x.md': '1', 'a-b/x.md': '2', 'ž.md': '3', '.hid': '4' }
  const stock = (at: string) => {
    mine(Object.fromEntries(Object.entries(STOCK).map(([f, text]) => [`${at}/${f}`, text])))
    mine({ '.bundled_manifest': 'moved:e64e\nnotes:4cb1b99f967984d763c24015d88f518b\n' })
  }
  const empty = () => fs.rmSync(here(''), { recursive: true, force: true })

  it('an unmodified skill of the engine makes way for the user’s version, and is kept aside', async () => {
    stock('web/notes')
    mine({ 'web/notes/__pycache__/c.pyc': 'c' })
    staged({ 'web/notes/SKILL.md': skill('notes', 'old') })
    expect(await write(['web/notes'])).toEqual({ done: 1, skipped: [], warnings: [{ name: 'web/notes', code: 'replacedStock' }] })
    expect(read('web/notes/SKILL.md')).toBe(skill('notes', 'old'))
    expect(fs.readdirSync(here('web/notes'))).toEqual(['SKILL.md'])
    expect([backup('web/notes/SKILL.md'), backup('web/notes/a/x.md')]).toEqual([STOCK['SKILL.md'], '1'])
    // The note of the shipped version stays: by it the engine sees a changed skill, and leaves it alone.
    expect(read('.bundled_manifest')).toContain('notes:4cb1')
    const before = snapshotTree(profile)
    // A run cut off here told nobody, so the next one says it again.
    expect(await write(['web/notes'])).toEqual({ done: 0, skipped: [{ name: 'web/notes', reason: 'exists' }], warnings: [{ name: 'web/notes', code: 'replacedStock' }] })
    expect(renames).toEqual({})
    expect(snapshotTree(profile)).toEqual(before)
  })

  it('also when the engine keeps it in another folder now', async () => {
    stock('new/notes')
    staged({ 'old/notes/SKILL.md': skill('notes', 'old') })
    expect((await write(['old/notes'])).warnings).toEqual([{ name: 'old/notes', code: 'replacedStock' }])
    expect([fs.existsSync(here('new/notes')), read('old/notes/SKILL.md'), backup('new/notes/SKILL.md')]).toEqual([false, skill('notes', 'old'), STOCK['SKILL.md']])
  })

  it('an earlier copy kept aside is not overwritten', async () => {
    stock('notes')
    put(join(profile, 'skills.before-import'), { 'notes/SKILL.md': 'first' })
    staged({ 'notes/SKILL.md': skill('notes') })
    await write(['notes'])
    expect([backup('notes/SKILL.md'), backup('notes-2/SKILL.md')]).toEqual(['first', STOCK['SKILL.md']])
  })

  it.each([
    ['was changed', { 'notes/SKILL.md': '---\nname: notes\n---\nchanged' }],
    ['the list has no hash of', { '.bundled_manifest': 'notes\n' }],
    ['has another skill in it', { 'notes/more/SKILL.md': '---\nname: more\n---\n' }]
  ])('a shipped one that %s stays', async (_, change) => {
    stock('notes')
    mine(change)
    const before = read('notes/SKILL.md')
    staged({ 'notes/SKILL.md': skill('notes', 'old') })
    expect((await write(['notes'])).warnings).toEqual([{ name: 'notes', code: 'renamed', detail: 'notes-imported' }])
    expect([read('notes/SKILL.md'), read('notes-imported/SKILL.md')]).toEqual([before, skill('notes-imported', 'old')])
    expect(fs.existsSync(join(profile, 'skills.before-import'))).toBe(false)
  })

  it('when the user’s version cannot be put in, ours comes back', async () => {
    stock('notes')
    staged({ 'notes/SKILL.md': skill('notes', 'old') })
    const rename = fs.promises.rename
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (to === here('notes') && String(from).startsWith(stage)) throw new Error('full')
      return rename(from, to)
    })
    expect(await write(['notes'])).toEqual({ done: 0, skipped: [{ name: 'notes', reason: 'failed' }] })
    spy.mockRestore()
    expect(read('notes/SKILL.md')).toBe(STOCK['SKILL.md'])
    expect((await write(['notes'])).done).toBe(1)
  })

  it('a run cut off after ours was set aside puts the user’s version in', async () => {
    put(join(profile, 'skills.before-import'), { 'notes/SKILL.md': STOCK['SKILL.md'] })
    staged({ 'notes/SKILL.md': skill('notes', 'old') })
    expect(await write(['notes'])).toEqual({ done: 1, skipped: [], warnings: [{ name: 'notes', code: 'replacedStock' }] })
    expect(read('notes/SKILL.md')).toBe(skill('notes', 'old'))
  })

  it.each([
    ['CRLF', '---\r\nname: notes\r\ndescription: x\r\n---\r\nname: notes\r\n', '---\r\nname: notes-imported\r\ndescription: x\r\n---\r\nname: notes\r\n'],
    ['a BOM, double quotes and a comment', '﻿---\ndescription: x\nname:  "notes"  # my own  \n---\n', '﻿---\ndescription: x\nname:  "notes-imported"  # my own  \n---\n'],
    ['single quotes and a name further in', "---\nmeta:\n  name: notes\nname: 'notes'\n---\n", "---\nmeta:\n  name: notes\nname: 'notes-imported'\n---\n"],
    ['what is no valid YAML, read line by line', '---\nname: notes\ndescription: Use: when\n---\n', '---\nname: notes-imported\ndescription: Use: when\n---\n']
  ])('next to the user’s own one it gets a new name, and not another byte changes: %s', async (_, before, after) => {
    const tail = Buffer.from([0xff, 0x00])
    mine({ 'notes/SKILL.md': skill('notes', 'mine') })
    staged({ 'notes/SKILL.md': before })
    fs.appendFileSync(join(stage, 'skills/notes/SKILL.md'), tail)
    expect(await write(['notes'])).toEqual({ done: 1, skipped: [], warnings: [{ name: 'notes', code: 'renamed', detail: 'notes-imported' }] })
    expect(fs.readFileSync(here('notes-imported/SKILL.md')).equals(Buffer.concat([Buffer.from(after), tail]))).toBe(true)
    expect(await write(['notes'])).toEqual({ done: 0, skipped: [{ name: 'notes', reason: 'exists' }], warnings: [{ name: 'notes', code: 'renamed', detail: 'notes-imported' }] })
  })

  it('a name that is not on one plain line stays, with a warning', async () => {
    for (const text of ['---\nname: >-\n  notes\n---\n', '---\nname: notes\n  two\n---\n', '---\nname: "no\\x74es"\n---\n', '---\n{name: notes}\n---\n']) {
      empty()
      mine({ 'notes/SKILL.md': skill('notes') })
      staged({ 'notes/SKILL.md': text })
      expect(await write(['notes'])).toEqual({ done: 1, skipped: [], warnings: [{ name: 'notes', code: 'nameClash' }] })
      expect(read('notes-imported/SKILL.md')).toBe(text)
      expect((await write(['notes'])).skipped).toEqual([{ name: 'notes', reason: 'exists' }])
    }
  })

  it('a name that one in another folder has counts too', async () => {
    mine({ 'x/mine/SKILL.md': skill('notes', 'mine'), 'x/mine/references/SKILL.md': skill('free'), '.archive/z/SKILL.md': skill('free') })
    staged({ 'web/notes/SKILL.md': skill('notes', 'old'), 'free/SKILL.md': skill('free') })
    expect((await write(['web/notes', 'free'])).warnings).toEqual([{ name: 'web/notes', code: 'renamed', detail: 'notes-imported' }])
    expect([fs.existsSync(here('web/notes')), read('web/notes-imported/SKILL.md')]).toEqual([false, skill('notes-imported', 'old')])
    expect((await write(['web/notes', 'free'])).done).toBe(0)
  })

  it('the same skill in another folder is there already', async () => {
    mine({ 'x/notes/SKILL.md': skill('notes') })
    staged({ 'notes/SKILL.md': skill('notes') })
    expect(await write(['notes'])).toEqual({ done: 0, skipped: [{ name: 'notes', reason: 'exists' }] })
  })

  it('a skill inside an imported one that shares its name with ours is named', async () => {
    mine({ 'sub/SKILL.md': skill('sub') })
    staged({ 'a/SKILL.md': skill('a'), 'a/sub/SKILL.md': skill('sub', 'old') })
    expect(await write(['a'])).toEqual({ done: 1, skipped: [], warnings: [{ name: 'a/sub', code: 'nameClash' }] })
  })

  it('a renamed skill gets its keys later too', async () => {
    mine({ 'notes/SKILL.md': skill('notes', 'mine') })
    staged({ 'notes/SKILL.md': skill('notes'), 'notes/.env': 'K=1' })
    await write(['notes'])
    expect(await write(['notes'], true)).toMatchObject({ done: 1, skipped: [] })
    expect(read('notes-imported/.env')).toBe('K=1')
  })

  it('says by what name each one can be loaded now, also when it was there already', async () => {
    mine({ 'notes/SKILL.md': skill('notes', 'mine'), 'odd/SKILL.md': skill('odd'), 'sub/SKILL.md': skill('sub') })
    staged({ 'web/notes/SKILL.md': skill('notes'), 'odd/SKILL.md': '---\nname: >-\n  odd\n---\n', 'free/SKILL.md': skill('free'), 'free/sub/SKILL.md': skill('sub', 'old') })
    for (const done of [3, 0]) {
      expect((await write(['web/notes', 'odd', 'free'])).done).toBe(done)
      // One whose name two have can be loaded by its path only.
      expect(renames).toEqual({ notes: 'notes-imported', 'web/notes': 'notes-imported', odd: 'odd-imported', sub: 'free/sub' })
    }
  })

  it('a folder of credentials stays behind as a whole, and comes later', async () => {
    staged({ 'a/SKILL.md': '# A', 'a/credentials/google.txt': 's', 'a/credentials/more/x.bin': 's' })
    fs.symlinkSync('credentials', join(stage, 'skills/a/link'))
    const missing = ['credentials/google.txt', 'credentials/more/x.bin', 'link']
    expect(await write(['a'])).toEqual({ done: 1, skipped: [{ name: 'a', reason: 'needsKeys', missing }] })
    expect(fs.readdirSync(here('a'))).toEqual(['SKILL.md'])
    expect(await write(['a'])).toEqual({ done: 0, skipped: [{ name: 'a', reason: 'exists' }, { name: 'a', reason: 'needsKeys', missing }] })
    expect(await write(['a'], true)).toEqual({ done: 1, skipped: [] })
    expect(read('a/credentials/more/x.bin')).toBe('s')
  })

  it('a folder called .env is no credential', async () => {
    staged({ 'a/SKILL.md': '# A', 'a/.env/bin/activate': 'x' })
    expect(await write(['a'])).toEqual({ done: 1, skipped: [] })
    expect(read('a/.env/bin/activate')).toBe('x')
  })

  it('a name that leaves the folder is refused', async () => {
    put(stage, { 'x/SKILL.md': 'x' })
    const bad = ['../x', '/etc', 'a/../../x', '', 'a//b', '.', 'a\0b']
    expect(await write(bad)).toEqual({ done: 0, skipped: [...bad].sort().map((name) => ({ name, reason: 'failed' })) })
    expect(fs.existsSync(here(''))).toBe(false)
  })

  it('never goes through a link, in the stage or here', async () => {
    const away = join(layout.root, 'away')
    put(away, { 'a/SKILL.md': '# away' })
    staged({ 'web/b/SKILL.md': '# B' })
    fs.symlinkSync(away, join(stage, 'skills/linked'))
    fs.mkdirSync(here(''), { recursive: true })
    fs.symlinkSync(away, here('web'))
    expect(await write(['linked/a', 'web/b'])).toEqual({ done: 0, skipped: [{ name: 'linked/a', reason: 'failed' }, { name: 'web/b', reason: 'failed' }] })
    expect(fs.readdirSync(away)).toEqual(['a'])
  })

  it('refuses a profile outside the engine', async () => {
    staged({ 'a/SKILL.md': '# A' })
    const elsewhere = tempUserData('elsewhere')
    await expect(writeSkills(stage, elsewhere, ['a'], false, layout)).rejects.toThrow(/pathOutside/)
    expect(fs.readdirSync(elsewhere)).toEqual([])
  })
})

it('isCredentialFile', () => {
  for (const p of ['apikey.json', 'apikeys.json', 'api-key.json', 'api-keys.json', 'openai-apikey.txt', 'APIKEY.json', 'api_key.json', 'api_key.txt', 'apiKeys.yml', 'keys.json', 'token.txt', 'token', '.token', 'my-secret.toml', 'credential.ini', 'cookies.json', '.envrc', 'prod.env', 'secrets/a.json', 'x/credentials/SKILL.md'])
    expect([p, isCredentialFile(p)]).toEqual([p, true])
  for (const p of ['.env', 'x/.env.local', 'key.pem', 'id_rsa', 'id_ed25519', '.npmrc', 'auth.json', 'google_token.json', 'client_secret_1.json', 'credentials', 'credentials.json', 'service-account.json', '.aws/config', 'secrets.yaml'])
    expect([p, isCredentialFile(p)]).toEqual([p, true])
  for (const p of ['SKILL.md', '.env.example', '.env.sample', 'keywords.json', 'tokenizer.json', 'auth.md', 'references/api-keys.md', 'id_rsa.pub', 'keyboard.json', 'apikeyboard.json', 'apikey.py', 'apikeys.md', 'token.py', 'tokens.md', 'keys.ts', 'monkey.txt', 'secretary.json', '.env/pyvenv.cfg'])
    expect([p, isCredentialFile(p)]).toEqual([p, false])
})
