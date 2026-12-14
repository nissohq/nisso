// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Share } from '../../shared/sharing'
import { freezeStateFiles } from '../state-file'
import { everLentIn, ShareStore } from './store'

let dir: string
const file = () => join(dir, 'sharing.json')
const share = (id = '0123456789abcdef', o: Partial<Share> = {}): Share => ({
  id, guestId: 'g1', sourceProfile: 'default', profile: `share-${id}`, revision: 1, state: 'preparing', reason: null,
  memory: 'read', guestMcp: false, folder: { path: '/x', write: false }, terminal: false, webSearch: true, mcp: ['notes'], dailyLimit: 50, ...o
})

beforeEach(() => { dir = fs.mkdtempSync(join(os.tmpdir(), 'sharing-store-')) })
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('ShareStore', () => {
  it('keeps a share across instances, in a file only the user can read', () => {
    new ShareStore(dir).put(share())
    const s = new ShareStore(dir)
    expect(s.list()).toEqual([share()])
    expect(s.get(share().id)).toEqual(share())
    expect(s.get('nope')).toBeNull()
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600)
  })
  it('replaces a share with the same id', () => {
    const s = new ShareStore(dir)
    s.put(share())
    s.put(share(undefined, { state: 'ready', revision: 2 }))
    expect(s.list()).toEqual([share(undefined, { state: 'ready', revision: 2 })])
  })
  it('keeps what only some shares have', () => {
    const s = share(undefined, { guestName: 'Anna', promptRevision: 3, deleteProfile: true })
    new ShareStore(dir).put(s)
    expect(new ShareStore(dir).list()).toEqual([s])
  })
  it('knows whether there ever was a share', () => {
    const s = new ShareStore(dir)
    expect(s.exists()).toBe(false)
    s.put(share())
    s.remove(share().id)
    expect(new ShareStore(dir).exists()).toBe(true)
  })
  it('remembers every folder it ever lent, for good', () => {
    const s = new ShareStore(dir)
    s.put(share())
    s.put(share(undefined, { folder: { path: '/y', write: true } }))
    s.put(share('1123456789abcdef', { folder: null }))
    s.remove(share().id)
    expect(new ShareStore(dir).everLent()).toEqual(['/x', '/y'])
    // an older file: what its shares lend
    fs.writeFileSync(file(), JSON.stringify({ version: 1, usedIds: [], shares: [share('2123456789abcdef', { folder: { path: '/z', write: false } })] }))
    expect(new ShareStore(dir).everLent()).toEqual(['/z'])
    expect(everLentIn(dir)).toEqual(['/z'])
    fs.writeFileSync(file(), '{')
    expect(() => everLentIn(dir)).toThrow()
    fs.rmSync(file())
    expect(everLentIn(dir)).toEqual([])
  })
  it('fails during a move, when nothing would be kept', () => {
    const s = new ShareStore(dir)
    s.put(share())
    const thaw = freezeStateFiles([join(dir, 'prefs.json')])
    try {
      expect(() => s.put(share(undefined, { state: 'ready' }))).toThrow('sharing.moving')
      expect(() => s.remove(share().id)).toThrow('sharing.moving')
    } finally {
      thaw()
    }
    expect(s.list()).toEqual([share()])
    s.remove(share().id)
    expect(s.list()).toEqual([])
  })
  it('is empty without a file, and reading makes none', () => {
    expect(new ShareStore(dir).list()).toEqual([])
    expect(fs.existsSync(file())).toBe(false)
  })
  it.each([
    ['no JSON', '{'],
    ['an empty file', ''],
    ['not an object', '[]'],
    ['no list of shares', '{"version":1,"usedIds":[]}'],
    ['no used ids', '{"version":1,"shares":[]}'],
    ['another version', '{"version":2,"shares":[],"usedIds":[]}'],
    ['a share in a bot of the owner', JSON.stringify({ version: 1, shares: [{ ...share(), profile: 'kira' }], usedIds: [] })],
    ['an unknown memory mode', JSON.stringify({ version: 1, shares: [{ ...share(), memory: 'all' }], usedIds: [] })]
  ])('throws for %s instead of saying there are no shares', (_n, text) => {
    fs.writeFileSync(file(), text)
    const s = new ShareStore(dir)
    expect(() => s.list()).toThrow('sharing.storeBroken')
    expect(() => s.get('x')).toThrow('sharing.storeBroken')
    expect(() => s.put(share())).toThrow('sharing.storeBroken')
    expect(() => s.remove('x')).toThrow('sharing.storeBroken')
    expect(fs.readFileSync(file(), 'utf8')).toBe(text)
  })
  it('throws when the file cannot be read', () => {
    fs.mkdirSync(file())
    expect(() => new ShareStore(dir).list()).toThrow('sharing.storeBroken')
  })
  it('never takes the id of an ended share again', () => {
    const s = new ShareStore(dir)
    s.put(share())
    s.remove(share().id)
    s.remove(share().id)
    expect(s.list()).toEqual([])
    expect(() => new ShareStore(dir).put(share())).toThrow('sharing.usedId')
    expect(JSON.parse(fs.readFileSync(file(), 'utf8')).usedIds).toEqual([share().id])
  })
  it('refuses a profile that another share has or had', () => {
    const s = new ShareStore(dir)
    const profile = 'share-0123456789abcdef'
    s.put(share('a1', { profile }))
    expect(() => s.put(share('a2', { profile }))).toThrow('sharing.usedId')
    s.remove('a1')
    expect(() => s.put(share('a2', { profile }))).toThrow('sharing.usedId')
    expect(() => s.put(share('a1', { profile: 'share-ffffffffffffffff' }))).toThrow('sharing.usedId')
  })
  it('does not write a share it could not read back', () => {
    expect(() => new ShareStore(dir).put(share(undefined, { profile: 'kira' }))).toThrow()
    expect(fs.existsSync(file())).toBe(false)
  })
})
