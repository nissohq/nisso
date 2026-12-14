// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { encodeError, LocalizedError } from '../../shared/i18n/errors'
import type { Share, ShareRules } from '../../shared/sharing'
import { freezeStateFiles, stateFilesFrozen } from '../state-file'
import { GuestBook, GuestStore, type GuestShares } from './guests'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const RULES: ShareRules = { memory: 'own', guestMcp: false, folder: null, terminal: false, webSearch: false, mcp: [], dailyLimit: 50 }
const LOGIN = 'anna@example.com'

let dir: string
let t: number
let shares: FakeShares
let book: GuestBook
let events: string[]
const file = () => join(dir, 'sharing-guests.json')
const raw = () => JSON.parse(fs.readFileSync(file(), 'utf8'))
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Like ShareService: one at a time for each share, and a share is on the list while it is being made. */
class FakeShares implements GuestShares {
  rows: Share[] = []
  does: Partial<Record<'create' | 'start' | 'stop' | 'end' | 'update', (id: string) => unknown>> = {}
  private queues = new Map<string, Promise<unknown>>()
  private queued<T>(id: string, f: () => Promise<T>): Promise<T> {
    const p = (this.queues.get(id) ?? Promise.resolve()).then(f, f)
    this.queues.set(id, p.catch(() => undefined))
    return p
  }
  private set(id: string, o: Partial<Share>): Share {
    const s = this.rows.find((x) => x.id === id)
    if (!s) throw new LocalizedError('sharing.unknown')
    this.rows = this.rows.map((x) => (x === s ? { ...s, ...o } : x))
    return this.get(id)!
  }
  list() { return this.rows }
  get(id: string) { return this.rows.find((s) => s.id === id) ?? null }
  recover = vi.fn(async () => undefined)
  create = vi.fn(async (guest: { id: string; name: string }, sourceProfile: string, rules: ShareRules, id = `x${this.create.mock.calls.length}`): Promise<Share> => {
    await Promise.resolve()
    this.rows = [...this.rows, { ...rules, id, guestId: guest.id, guestName: guest.name, sourceProfile, profile: `share-${id}`, revision: 1, state: 'preparing', reason: null }]
    return this.queued(id, async () => {
      try {
        await this.does.create?.(sourceProfile)
      } catch (e) {
        this.rows = this.rows.filter((s) => s.id !== id)
        throw e
      }
      return this.set(id, { state: 'ready' })
    })
  })
  start = vi.fn((id: string) => this.queued(id, async () => {
    await this.does.start?.(id)
    return this.set(id, { state: 'ready', reason: null })
  }))
  stop = vi.fn((id: string) => this.queued(id, async () => {
    events.push('stop')
    this.set(id, { state: 'stopped', reason: null }) // on record before anything is
    const ok = (await this.does.stop?.(id)) !== false
    this.set(id, { state: 'stopped', reason: ok ? null : encodeError('sharing.stopFailed') })
    return { stopped: ok }
  }))
  end = vi.fn((id: string, o: { deleteProfile: boolean }) => this.queued(id, async () => {
    if (stateFilesFrozen()) throw new LocalizedError('sharing.moving')
    this.set(id, { state: 'ending', deleteProfile: o.deleteProfile })
    if ((await this.does.end?.(id)) === false) {
      this.set(id, { reason: encodeError('sharing.stopFailed') })
      return { stopped: false }
    }
    this.rows = this.rows.filter((s) => s.id !== id)
    return { stopped: true }
  }))
  update = vi.fn((id: string, rules: ShareRules, guestName?: string) => this.queued(id, async () => {
    await this.does.update?.(id)
    return this.set(id, { ...rules, ...(guestName ? { guestName } : {}) })
  }))
}

const open = () => {
  book = new GuestBook(new GuestStore(dir), shares, () => t)
  book.onChange((id) => events.push(`changed ${id === null ? 'all' : 'one'}`))
  return book
}
/** The app quits and starts again. */
const restart = () => {
  book.close()
  return open()
}
const inviteOf = (...bots: string[]) => book.invite({ guestName: 'Anna', accessUntil: null, shares: bots.map((sourceProfile) => ({ sourceProfile, rules: RULES })) })
const joined = (...bots: string[]) => book.join(LOGIN, inviteOf(...bots).code, 'MacBook')!
/** A guest that has their token. */
const guest = async (...bots: string[]) => {
  const j = joined(...bots)
  await book.answer(j.request, true)
  const c = book.claim(LOGIN, j.request, j.secret)
  if (c.state !== 'approved') throw new Error(c.state)
  const id = book.guests().at(-1)!.id
  return { id, token: c.token, shares: () => shares.rows.filter((s) => s.guestId === id) }
}
const may = (token: string, login = LOGIN) => {
  const v = book.verify(login, token)
  return 'error' in v ? v.error : 'in'
}

beforeEach(async () => {
  vi.useFakeTimers()
  dir = fs.mkdtempSync(join(os.tmpdir(), 'sharing-guests-'))
  t = 1_000 * DAY
  events = []
  shares = new FakeShares()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  open()
  await book.setOn(true)
})
afterEach(() => {
  book.close()
  vi.useRealTimers()
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('before sharing is first turned on', () => {
  it('nothing is written and no timer runs', async () => {
    book.close()
    fs.rmSync(file())
    open()
    await book.start()
    await book.setOn(false)
    await book.expire()
    expect(book.isOn()).toBe(false)
    expect([book.guests(), book.requests(), book.invites()]).toEqual([[], [], []])
    expect(book.join(LOGIN, 'x', 'Mac')).toBeNull()
    expect(book.claim(LOGIN, 'x', 'y')).toEqual({ state: 'refused' })
    expect(book.verify(LOGIN, 'x')).toEqual({ error: 'refused' })
    expect(() => inviteOf('kira')).toThrow('sharing.off')
    expect(fs.readdirSync(dir)).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
    expect(shares.recover).not.toHaveBeenCalled()
  })
})

describe('an invite', () => {
  it('lets one guest ask, once', () => {
    const { code } = inviteOf('kira')
    expect(book.invites()).toEqual([{ id: expect.any(String), guestName: 'Anna', expiresAt: t + DAY, bots: ['kira'] }])
    expect(book.join(LOGIN, code, 'Mac\nBook')).toEqual({ request: expect.any(String), secret: expect.stringMatching(/^[0-9a-f]{64}$/), number: expect.stringMatching(/^\d{6}$/) })
    expect(book.invites()).toEqual([])
    expect(book.requests()).toMatchObject([{ guestName: 'Anna', device: 'Mac Book', login: LOGIN, at: t, bots: ['kira'] }])
    expect(JSON.stringify(book.requests())).not.toMatch(/hash|secret/i)
    expect(book.join(LOGIN, code, 'Mac')).toBeNull()
  })
  it('dies after 24 hours', () => {
    const a = inviteOf('kira')
    const b = inviteOf('kira')
    t += DAY - 1
    expect(book.join(LOGIN, a.code, 'Mac')).not.toBeNull()
    t += 1
    expect(book.join(LOGIN, b.code, 'Mac')).toBeNull()
    expect(book.invites()).toEqual([])
  })
  it('dies after 5 wrong tries for it, also over a restart, and no other with it', () => {
    const a = inviteOf('kira')
    const b = inviteOf('kira')
    const wrong = `${a.code.slice(0, -1)}${a.code.endsWith('0') ? '1' : '0'}`
    for (let i = 0; i < 5; i++) {
      restart()
      expect(book.join(LOGIN, wrong, 'Mac')).toBeNull()
    }
    expect(book.join(LOGIN, a.code, 'Mac')).toBeNull()
    expect(book.join(LOGIN, b.code, 'Mac')).not.toBeNull()
  })
  it('a try that names no open invite is refused, and counts and writes nothing', () => {
    const a = inviteOf('kira')
    const dead = inviteOf('kira')
    book.cancelInvite(dead.id)
    const before = fs.readFileSync(file(), 'utf8')
    events = []
    for (const code of ['', 'x', '.', `.${a.code}`, a.code.split('.')[1], dead.code, '__proto__.x', ...Array(20).fill('nope.nope')]) {
      expect(book.join(LOGIN, code, 'Mac')).toBeNull()
    }
    expect(fs.readFileSync(file(), 'utf8')).toBe(before)
    expect(events).toEqual([])
    expect(book.join(LOGIN, a.code, 'Mac')).not.toBeNull()
  })
  it('has a code that names it and cannot be guessed', () => {
    const { id, code } = inviteOf('kira')
    expect(code).toMatch(new RegExp(`^${id}\\.[0-9a-f]{32,}$`))
  })
  it('can be cancelled', () => {
    const { id, code } = inviteOf('kira')
    book.cancelInvite(id)
    book.cancelInvite(id)
    expect(book.join(LOGIN, code, 'Mac')).toBeNull()
  })
  it('needs a name, a bot and rules that are rules', () => {
    const o = { guestName: 'Anna', accessUntil: null, shares: [{ sourceProfile: 'kira', rules: RULES }] }
    expect(() => book.invite({ ...o, guestName: ' \n' })).toThrow()
    expect(() => book.invite({ ...o, shares: [] })).toThrow()
    expect(() => book.invite({ ...o, shares: [{ sourceProfile: 'kira', rules: { ...RULES, memory: 'all' as never } }] })).toThrow()
    expect(book.invites()).toEqual([])
  })
  it('is no use without a login, or while sharing is off', async () => {
    const { code } = inviteOf('kira')
    expect(book.join('', code, 'Mac')).toBeNull()
    await book.setOn(false)
    expect(book.join(LOGIN, code, 'Mac')).toBeNull()
  })
})

describe('a request', () => {
  it('waits, then gives the token once', async () => {
    const j = joined('kira')
    expect(book.claim(LOGIN, j.request, j.secret)).toEqual({ state: 'waiting' })
    await book.answer(j.request, true)
    const c = book.claim(LOGIN, j.request, j.secret)
    expect(c).toEqual({ state: 'approved', token: expect.stringMatching(/^[0-9a-f]{64}$/) })
    expect(book.claim(LOGIN, j.request, j.secret)).toEqual({ state: 'refused' })
    expect(may((c as { token: string }).token)).toBe('in')
  })
  it.each<[string, (j: { request: string; secret: string }) => [string, string, string]]>([
    ['another login', (j) => ['bob@example.com', j.request, j.secret]],
    ['a wrong secret', (j) => [LOGIN, j.request, 'f'.repeat(64)]],
    ['no secret', (j) => [LOGIN, j.request, '']],
    ['an unknown request', (j) => [LOGIN, 'nope', j.secret]]
  ])('%s is refused, and takes nothing away', async (_n, args) => {
    const j = joined('kira')
    expect(book.claim(...args(j))).toEqual({ state: 'refused' })
    await book.answer(j.request, true)
    expect(book.claim(...args(j))).toEqual({ state: 'refused' })
    expect(book.claim(LOGIN, j.request, j.secret).state).toBe('approved')
  })
  it('dies after 24 hours', async () => {
    const j = joined('kira')
    t += DAY
    expect(book.requests()).toEqual([])
    expect(book.claim(LOGIN, j.request, j.secret)).toEqual({ state: 'refused' })
    await expect(book.answer(j.request, true)).rejects.toThrow('sharing.noRequest')
    expect(book.guests()).toEqual([])
  })
  it('that is approved at the last moment can still be claimed', async () => {
    const j = joined('kira')
    t += DAY - 1
    await book.answer(j.request, true)
    t += HOUR
    expect(book.claim(LOGIN, j.request, j.secret).state).toBe('approved')
  })
  it('that is refused makes no guest', async () => {
    const j = joined('kira')
    await book.answer(j.request, false)
    expect(book.claim(LOGIN, j.request, j.secret)).toEqual({ state: 'refused' })
    expect([book.guests(), book.requests(), shares.rows]).toEqual([[], [], []])
    await expect(book.answer(j.request, true)).rejects.toThrow('sharing.noRequest')
  })
  it('the same login twice makes two guests', async () => {
    const a = await guest('kira')
    const b = await guest('kira')
    expect(a.id).not.toBe(b.id)
    expect([may(a.token), may(b.token)]).toEqual(['in', 'in'])
    await book.revoke(a.id, { deleteProfile: false })
    expect([may(a.token), may(b.token)]).toEqual(['refused', 'in'])
    expect(shares.rows.map((s) => s.guestId)).toEqual([b.id])
  })
})

describe('approving', () => {
  it('makes the shares with the rules of the invite', async () => {
    const rules = { ...RULES, webSearch: true, dailyLimit: 7 }
    const { code } = book.invite({ guestName: ' Anna ', accessUntil: t + DAY, shares: [{ sourceProfile: 'kira', rules }, { sourceProfile: 'bela', rules: RULES }] })
    const j = book.join(LOGIN, code, 'Mac')!
    await book.answer(j.request, true)
    const [g] = book.guests()
    expect(g).toMatchObject({ name: 'Anna', device: 'Mac', login: LOGIN, state: 'active', expiresAt: t + DAY, createdAt: t, lastSeenAt: null, notStopped: false })
    expect(book.sharesOf(g.id)).toMatchObject([{ ...rules, guestName: 'Anna', sourceProfile: 'kira', state: 'ready' }, { sourceProfile: 'bela', state: 'ready' }])
    expect(raw().guests[0].planned).toEqual([])
  })
  it('does not make the guest wait for the shares', async () => {
    shares.does.create = () => wait(60_000)
    const j = joined('kira')
    const done = book.answer(j.request, true)
    expect(book.requests()).toEqual([])
    expect(book.claim(LOGIN, j.request, j.secret).state).toBe('approved')
    const [g] = book.guests()
    expect(book.sharesOf(g.id)).toMatchObject([{ sourceProfile: 'kira', state: 'preparing' }])
    await tick(60_000)
    await done
    expect(book.sharesOf(g.id)).toMatchObject([{ state: 'ready' }])
  })
  it('twice makes one guest and one share', async () => {
    shares.does.create = () => wait(1_000)
    const j = joined('kira')
    const both = [book.answer(j.request, true), book.answer(j.request, true)]
    await expect(book.answer(j.request, false)).rejects.toThrow('sharing.noRequest')
    await tick(5_000)
    await Promise.all(both)
    expect(book.guests()).toHaveLength(1)
    expect(shares.rows).toHaveLength(1)
  })
  it('a share that cannot be made leaves the guest approved, with it stopped and its reason', async () => {
    shares.does.create = (bot) => { if (bot === 'kira') throw new LocalizedError('sharing.sourceGone') }
    const g = await guest('kira', 'bela')
    expect(may(g.token)).toBe('in')
    const list = book.sharesOf(g.id)
    expect(list.map((s) => [s.sourceProfile, s.state, s.reason])).toEqual([['bela', 'ready', null], ['kira', 'stopped', encodeError('sharing.sourceGone')]])
    // The owner can try again, change it, or let it be.
    const of = () => book.sharesOf(g.id)[1]
    await expect(book.startShare(of().id)).rejects.toThrow('sharing.sourceGone')
    expect(await book.updateShare(of().id, { ...RULES, dailyLimit: 3 })).toMatchObject({ dailyLimit: 3 })
    expect(of()).toMatchObject({ state: 'stopped', dailyLimit: 3, reason: encodeError('sharing.sourceGone') })
    shares.does = {}
    expect(await book.startShare(of().id)).toMatchObject({ sourceProfile: 'kira', dailyLimit: 3, state: 'ready' })
    expect(raw().guests[0].planned).toEqual([])
  })
  it('with its rules put right it is made', async () => {
    shares.does.create = () => { throw new LocalizedError('sharing.folderMissing') }
    const g = await guest('kira')
    shares.does = {}
    const fixed = await book.updateShare(book.sharesOf(g.id)[0].id, { ...RULES, dailyLimit: 3 })
    expect(fixed).toMatchObject({ state: 'ready', reason: null, dailyLimit: 3 })
    expect(book.sharesOf(g.id)).toEqual([fixed])
    expect(raw().guests[0].planned).toEqual([])
  })
  it('one that was not made can be let go', async () => {
    shares.does.create = () => { throw new Error('no') }
    const g = await guest('kira')
    const [s] = book.sharesOf(g.id)
    expect(s.reason).toBe(encodeError('sharing.checkFailed'))
    expect(await book.endShare(s.id, { deleteProfile: false })).toEqual({ stopped: true })
    expect(book.sharesOf(g.id)).toEqual([])
  })
  it('a quit in the middle goes on at the next start, with no share twice', async () => {
    shares.does.create = (bot) => (bot === 'bela' ? wait(1e9) : undefined)
    const j = joined('kira', 'bela')
    void book.answer(j.request, true)
    await tick()
    const before = raw()
    expect(before.guests[0].planned.map((p: { sourceProfile: string }) => p.sourceProfile)).toEqual(['bela'])
    // As if the first one's making had not been noted down either.
    const made = shares.rows[0]
    before.guests[0].planned.unshift({ id: made.id, sourceProfile: 'kira', rules: RULES, reason: null })
    const old = shares.rows
    shares = new FakeShares()
    shares.rows = old.filter((s) => s.state === 'ready') // the other one is cleared away by recover
    restart()
    fs.writeFileSync(file(), JSON.stringify(before))
    await book.start()
    expect(shares.rows.map((s) => [s.sourceProfile, s.state])).toEqual([['kira', 'ready'], ['bela', 'ready']])
    expect(shares.rows[1].id).not.toBe(old[1].id) // an id is never used again
    expect(book.claim(LOGIN, j.request, j.secret).state).toBe('approved')
  })
  it('while sharing is off makes the shares when it is on again', async () => {
    const j = joined('kira')
    await book.setOn(false)
    await book.answer(j.request, true)
    expect(shares.rows).toEqual([])
    await book.setOn(true)
    expect(shares.rows).toMatchObject([{ state: 'ready' }])
  })
  it('and revoking before the shares are made leaves neither', async () => {
    shares.does.create = () => wait(60_000)
    const j = joined('kira', 'bela')
    const approved = book.answer(j.request, true)
    await tick()
    const [g] = book.guests()
    const revoked = book.revoke(g.id, { deleteProfile: true })
    expect(book.claim(LOGIN, j.request, j.secret)).toEqual({ state: 'refused' })
    await tick(60_000)
    await approved
    expect(await revoked).toEqual({ stopped: true })
    expect(shares.rows).toEqual([])
    expect(shares.create).toHaveBeenCalledTimes(1)
    expect(book.guests()).toEqual([])
  })
  it.each([[0], [30_000]])('and suspending while a share is made (%d ms later) leaves it stopped', async (ms) => {
    shares.does.create = () => wait(60_000)
    const j = joined('kira')
    void book.answer(j.request, true)
    await tick(ms)
    const suspended = book.suspend(book.guests()[0].id)
    await tick(60_000)
    expect(await suspended).toEqual({ stopped: true })
    expect(shares.rows).toMatchObject([{ state: 'stopped', reason: null }])
  })
})

describe('verify', () => {
  it('lets in only the right token of the right login', async () => {
    const g = await guest('kira')
    const v = book.verify(LOGIN, g.token)
    expect(v).toMatchObject({ guest: { id: g.id, name: 'Anna' } })
    expect(JSON.stringify(v)).not.toMatch(/hash/i)
    for (const [token, login] of [['', LOGIN], ['f'.repeat(64), LOGIN], [g.token, 'bob@example.com'], [g.token, ''], [g.token.slice(1), LOGIN]]) {
      expect(may(token, login)).toBe('refused')
    }
    await book.revoke(g.id, { deleteProfile: false })
    expect(may(g.token)).toBe('refused')
  })
  it('says suspended or expired only to the right token and login', async () => {
    const a = await guest('kira')
    const b = await guest('kira')
    await book.suspend(a.id)
    await book.setGuest(b.id, { expiresAt: t + HOUR })
    expect(may(b.token)).toBe('in')
    t += HOUR
    expect([may(a.token), may(b.token)]).toEqual(['suspended', 'expired'])
    expect([may(a.token, 'x'), may(b.token, 'x'), may('x')]).toEqual(['refused', 'refused', 'refused'])
    expect(book.guests().map((g) => g.state)).toEqual(['suspended', 'expired'])
  })
  it('a guest that has not got their token yet opens nothing', async () => {
    await book.answer(joined('kira').request, true)
    expect([may(''), may('null')]).toEqual(['refused', 'refused'])
  })
  it('refuses everyone while sharing is off', async () => {
    const g = await guest('kira')
    await book.setOn(false)
    expect(may(g.token)).toBe('refused')
  })
  it('notes when they were last seen, at most once a minute, also when it cannot', async () => {
    const g = await guest('kira')
    may(g.token)
    const at = t
    t += 59_000
    may(g.token)
    expect(book.guests()[0].lastSeenAt).toBe(at)
    t += 1_000
    const thaw = freezeStateFiles([join(dir, 'prefs.json')])
    expect(may(g.token)).toBe('in')
    thaw()
    may(g.token)
    expect(book.guests()[0].lastSeenAt).toBe(t)
  })
})

describe('the file', () => {
  it('holds no code, token or secret, and only the user can read it', async () => {
    const { code } = inviteOf('kira')
    const open2 = inviteOf('kira').code
    const j = book.join(LOGIN, code, 'Mac')!
    await book.answer(j.request, true)
    const c = book.claim(LOGIN, j.request, j.secret) as { token: string }
    const k = book.join(LOGIN, inviteOf('kira').code, 'Mac')!
    const text = fs.readFileSync(file(), 'utf8')
    for (const secret of [code, open2, j.secret, k.secret, c.token]) {
      for (const part of secret.split('.')) if (part.length > 20) expect(text).not.toContain(part)
      expect(text).not.toContain(secret)
    }
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600)
  })
  it.each([['no JSON', '{'], ['empty', ''], ['another version', '{"version":2,"on":true,"guests":[],"invites":[],"requests":[]}'], ['no guests', '{"version":1,"on":true}']])('that is broken (%s) lets nobody in', async (_n, text) => {
    const g = await guest('kira')
    fs.writeFileSync(file(), text)
    const calls: (() => unknown)[] = [
      () => book.isOn(), () => book.guests(), () => book.requests(), () => book.invites(), () => inviteOf('kira'), () => book.cancelInvite('x'),
      () => book.join(LOGIN, 'x', 'Mac'), () => book.claim(LOGIN, 'x', 'y'), () => book.verify(LOGIN, g.token), () => book.sharesOf(g.id)
    ]
    for (const call of calls) expect(call).toThrow('sharing.storeBroken')
    const asyncCalls: (() => Promise<unknown>)[] = [
      () => book.answer('x', true), () => book.resume(g.id),
      () => book.expire(), () => book.setOn(true), () => book.start(), () => book.setGuest(g.id, { name: 'x' }),
      () => book.addShare(g.id, 'kira', RULES), () => book.startShare('x'), () => book.updateShare('x', RULES), () => book.endShare('x', { deleteProfile: true })
    ]
    for (const call of asyncCalls) await expect(call()).rejects.toThrow('sharing.storeBroken')
    expect(fs.readFileSync(file(), 'utf8')).toBe(text)
    await tick(60_000) // the timer does not crash the app either
  })
  it('during a move nothing is promised that would not be kept', async () => {
    const { code } = inviteOf('kira')
    const thaw = freezeStateFiles([join(dir, 'prefs.json')])
    expect(() => book.join(LOGIN, code, 'Mac')).toThrow('sharing.moving')
    thaw()
    expect(book.join(LOGIN, code, 'Mac')).not.toBeNull()
  })
})

describe('ending access', () => {
  it('first keeps the guest out, then tells, then stops', async () => {
    const g = await guest('kira')
    events = []
    let seen = ''
    book.onChange(() => { seen ||= `${may(g.token)} ${raw().guests[0].state}` })
    const done = book.suspend(g.id)
    expect(may(g.token)).toBe('suspended')
    expect(seen).toBe('suspended suspended')
    await done
    expect(events.slice(0, 2)).toEqual(['changed one', 'stop'])
  })
  it('a listener that fails does not hold it up', async () => {
    const g = await guest('kira')
    book.onChange(() => { throw new Error('x') })
    expect(await book.suspend(g.id)).toEqual({ stopped: true })
  })
  it('stops all shares at the same time', async () => {
    const g = await guest('a', 'b', 'c')
    shares.does.stop = shares.does.end = () => wait(3_000)
    let done = false
    void book.suspend(g.id).then(() => { done = true })
    await tick(4_999)
    expect(done).toBe(true)
    expect(shares.rows.every((s) => s.state === 'stopped')).toBe(true)
    done = false
    void book.revoke(g.id, { deleteProfile: true }).then(() => { done = true })
    await tick(4_999)
    expect(done).toBe(true)
    expect(shares.end.mock.calls.map((c) => c[1])).toEqual(Array(3).fill({ deleteProfile: true }))
    expect([shares.rows, book.guests()]).toEqual([[], []])
  })
  it.each(['says no', 'throws'])('one that %s leaves notStopped, and is tried again every 30 seconds', async (how) => {
    const g = await guest('a', 'b')
    const [bad] = g.shares()
    shares.does.stop = (id) => {
      if (id !== bad.id) return true
      if (how === 'throws') throw new Error('x')
      return false
    }
    expect(await book.suspend(g.id)).toEqual({ stopped: false })
    expect(book.guests()).toMatchObject([{ state: 'suspended', notStopped: true }])
    shares.stop.mockClear()
    await tick(30_000)
    expect(shares.stop.mock.calls).toEqual([[bad.id]])
    shares.does = {}
    await tick(30_000)
    expect(book.guests()).toMatchObject([{ notStopped: false }])
    shares.stop.mockClear()
    await tick(90_000)
    expect(shares.stop).not.toHaveBeenCalled()
  })
  it('revoke deletes the token at once, even when nothing can be stopped', async () => {
    const g = await guest('a')
    shares.does.end = () => false
    const done = book.revoke(g.id, { deleteProfile: true })
    expect(raw().guests[0]).toMatchObject({ tokenHash: null, state: 'ending' })
    expect(may(g.token)).toBe('refused')
    expect(await done).toEqual({ stopped: false })
    expect(book.guests()).toMatchObject([{ state: 'ending', notStopped: true }])
    await expect(book.resume(g.id)).rejects.toThrow('sharing.noGuest')
    await expect(book.suspend(g.id)).rejects.toThrow('sharing.noGuest')
    await expect(book.addShare(g.id, 'kira', RULES)).rejects.toThrow('sharing.noGuest')
    shares.does = {}
    await tick(30_000)
    expect([shares.rows, book.guests()]).toEqual([[], []])
    expect(shares.end.mock.lastCall![1]).toEqual({ deleteProfile: true })
  })
  it('a quit in the middle of a revoke is finished at the next start', async () => {
    const g = await guest('a')
    shares.does.end = () => wait(1e9)
    void book.revoke(g.id, { deleteProfile: true })
    await tick()
    const old = shares.rows
    shares = new FakeShares()
    shares.rows = old
    restart()
    expect(may(g.token)).toBe('refused')
    await book.start()
    expect([shares.rows, book.guests()]).toEqual([[], []])
  })
  it('a quit in the middle of a suspend too', async () => {
    const g = await guest('a')
    shares.does.stop = () => wait(1e9)
    void book.suspend(g.id)
    await tick()
    const old = shares.rows
    shares = new FakeShares()
    shares.rows = old
    restart()
    await book.start()
    expect(shares.rows).toMatchObject([{ state: 'stopped', reason: null }])
  })
  it('a list of shares that cannot be read does not let the guest in', async () => {
    const g = await guest('a')
    const list = vi.spyOn(shares, 'list').mockImplementation(() => { throw new LocalizedError('sharing.storeBroken') })
    expect(await book.suspend(g.id)).toEqual({ stopped: false })
    expect(may(g.token)).toBe('suspended')
    list.mockRestore()
    await tick(30_000)
    expect(shares.rows).toMatchObject([{ state: 'stopped' }])
  })
  it.each<[string, (id: string) => Promise<unknown>, string]>([
    ['suspend', (id) => book.suspend(id), 'suspended'], ['revoke', (id) => book.revoke(id, { deleteProfile: false }), 'refused'], ['setOn', () => book.setOn(false), 'refused']
  ])('%s that cannot be put on record says so, and still keeps the guest out', async (_n, act, says) => {
    const g = await guest('a')
    const thaw = freezeStateFiles([join(dir, 'prefs.json')])
    try {
      await expect(act(g.id)).rejects.toThrow('sharing.moving')
      expect(may(g.token)).toBe(says)
      expect(shares.rows.filter((s) => s.state === 'ready')).toEqual([])
    } finally {
      thaw()
    }
  })
  it('the share of an unknown guest', async () => {
    await expect(book.suspend('nope')).rejects.toThrow('sharing.noGuest')
    await expect(book.revoke('nope', { deleteProfile: true })).rejects.toThrow('sharing.noGuest')
  })
})

describe('what cannot be put on record', () => {
  const acts: [string, (id: string) => Promise<unknown>, string][] = [
    ['suspend', (id) => book.suspend(id), 'suspended'], ['revoke', (id) => book.revoke(id, { deleteProfile: false }), 'refused'], ['setOn', () => book.setOn(false), 'refused']
  ]
  const during = async (act: (id: string) => Promise<unknown>) => {
    const g = await guest('a')
    const thaw = freezeStateFiles([join(dir, 'prefs.json')])
    onTestFinished(thaw)
    await expect(act(g.id)).rejects.toThrow('sharing.moving')
    return { g, thaw }
  }
  it.each(acts)('%s during a move also holds after a quit', async (_n, act, says) => {
    const { g, thaw } = await during(act)
    expect(shares.rows.map((s) => s.state)).toEqual(['stopped'])
    restart()
    expect(may(g.token)).toBe(says)
    thaw()
    expect(may(g.token)).toBe(says)
  })
  it.each(acts)('%s is tried again, and says so until then', async (_n, act, says) => {
    const { g, thaw } = await during(act)
    await tick(30_000)
    expect(book.guests()).toMatchObject([{ notStopped: true }])
    await expect(act(g.id)).rejects.toThrow('sharing.moving')
    thaw()
    await tick(30_000)
    expect(book.guests().filter((x) => x.notStopped)).toEqual([])
    expect(fs.readdirSync(dir)).toEqual(['sharing-guests.json'])
    if (says === 'suspended') expect(raw().guests[0].state).toBe('suspended')
    restart()
    expect(may(g.token)).toBe(says)
    if (says === 'refused' && _n === 'revoke') expect(book.guests()).toEqual([])
  })
  it.each(acts)('%s is kept even with no file at all, and stored once that can be', async (_n, act, says) => {
    const g = await guest('a')
    const save = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw new Error('ENOSPC') })
    await expect(act(g.id)).rejects.toThrow('ENOSPC')
    expect(may(g.token)).toBe(says)
    await tick(30_000)
    expect(may(g.token)).toBe(says)
    save.mockRestore()
    await tick(30_000)
    restart()
    expect(may(g.token)).toBe(says)
  })
  it('resume and on take it back, for good', async () => {
    const { g, thaw } = await during((id) => book.suspend(id))
    await expect(book.setOn(false)).rejects.toThrow('sharing.moving')
    await expect(book.resume(g.id)).rejects.toThrow('sharing.moving')
    thaw()
    await book.resume(g.id)
    await book.setOn(true)
    expect(may(g.token)).toBe('in')
    restart()
    expect(may(g.token)).toBe('in')
  })
  it.each([['{"off":true,"guests":{}}'], ['{']])('a note that is left over does not undo the first on (%s)', async (text) => {
    book.close()
    fs.rmSync(file())
    fs.writeFileSync(join(dir, 'sharing-kept-out.json'), text)
    open()
    await book.setOn(true)
    expect(book.isOn()).toBe(true)
    restart()
    expect(book.isOn()).toBe(true)
    expect(may((await guest('a')).token)).toBe('in')
  })
  it('a note of it that cannot be read lets nobody in', async () => {
    const { g, thaw } = await during((id) => book.suspend(id))
    thaw()
    book.close()
    for (const n of fs.readdirSync(dir)) if (n !== 'sharing-guests.json') fs.writeFileSync(join(dir, n), '{')
    open()
    expect(() => book.verify(LOGIN, g.token)).toThrow('sharing.storeBroken')
    // Nor does another one that is kept out make up for it.
    await expect(book.suspend('other')).rejects.toThrow('sharing.storeBroken')
    expect(may(g.token)).toBe('refused')
  })
})

describe('a broken file of guests', () => {
  it.each<[string, (id: string) => Promise<unknown>, string[], string]>([
    ['suspend', (id) => book.suspend(id), ['stopped', 'ready'], 'suspended'], ['revoke', (id) => book.revoke(id, { deleteProfile: false }), ['stopped', 'ready'], 'refused'],
    ['off', () => book.setOn(false), ['stopped', 'stopped'], 'refused']
  ])('%s stops the shares all the same, then throws, and holds when it can be read again', async (_n, act, states, says) => {
    const g = await guest('a')
    await guest('b')
    const text = fs.readFileSync(file(), 'utf8')
    fs.writeFileSync(file(), '{')
    await expect(act(g.id)).rejects.toThrow('sharing.storeBroken')
    expect(shares.rows.map((s) => s.state)).toEqual(states)
    expect(fs.readFileSync(file(), 'utf8')).toBe('{')
    fs.writeFileSync(file(), text)
    restart()
    expect(may(g.token)).toBe(says)
  })
  it('no share is stopped anew while it is being stopped', async () => {
    const g = await guest('a', 'b')
    fs.writeFileSync(file(), '{')
    const [slow] = g.shares()
    shares.does.stop = (id) => (id === slow.id ? wait(100_000) : false)
    const all = [book.setOn(false), book.suspend(g.id)].map((p) => p.catch((e: Error) => e.message))
    await tick(95_000)
    const count = (id: string) => shares.stop.mock.calls.filter((c) => c[0] === id).length
    expect(count(slow.id)).toBe(1)
    expect(count(g.shares()[1].id)).toBeGreaterThan(2)
    await tick(10_000)
    for (const e of await Promise.all(all)) expect(e).toContain('sharing.storeBroken')
  })
  it('what did not stop is tried again', async () => {
    await guest('a')
    fs.writeFileSync(file(), '{')
    shares.does.stop = () => false
    await expect(book.setOn(false)).rejects.toThrow('sharing.storeBroken')
    shares.stop.mockClear()
    await tick(30_000)
    expect(shares.stop).toHaveBeenCalledTimes(1)
    shares.does = {}
    await tick(60_000)
    expect(shares.stop).toHaveBeenCalledTimes(2)
  })
})

describe('what the record says too early', () => {
  it('a second suspend during the first waits for it', async () => {
    const g = await guest('a')
    let ok: unknown
    shares.does.stop = () => wait(3_000).then(() => ok)
    const first = book.suspend(g.id)
    await tick(1_000)
    expect(g.shares()).toMatchObject([{ state: 'stopped', reason: null }])
    let second: unknown
    ok = false
    void book.suspend(g.id).then((r) => { second = r })
    await tick(1_000)
    expect(second).toBeUndefined()
    await tick(10_000)
    expect(await first).toEqual({ stopped: false })
    expect(second).toEqual({ stopped: false })
    ok = true
    await tick(30_000)
    expect(book.guests()).toMatchObject([{ notStopped: false }])
  })
  it('one whose stop failed is stopped again, whatever it says', async () => {
    const g = await guest('a')
    shares.does.stop = () => { throw new Error('x') }
    await book.suspend(g.id)
    expect(g.shares()).toMatchObject([{ state: 'stopped', reason: null }])
    expect(await book.suspend(g.id)).toEqual({ stopped: false })
    shares.does = {}
    expect(await book.suspend(g.id)).toEqual({ stopped: true })
  })
  it('one that cannot be ended is stopped', async () => {
    const g = await guest('a')
    const thaw = freezeStateFiles([join(dir, 'prefs.json')])
    await expect(book.revoke(g.id, { deleteProfile: true })).rejects.toThrow('sharing.moving')
    thaw()
    expect(g.shares()).toMatchObject([{ state: 'stopped' }])
  })
})

describe('a share whose guest is not on record', () => {
  const lose = async () => {
    await guest('a', 'b')
    book.close()
    fs.rmSync(file())
    open()
  }
  it('is stopped at start when the file was lost, and no file is made', async () => {
    await lose()
    await book.start()
    expect(shares.rows.map((s) => s.state)).toEqual(['stopped', 'stopped'])
    expect(fs.readdirSync(dir)).toEqual([])
  })
  it('is stopped when the guests change', async () => {
    await lose()
    await book.setOn(true)
    await tick()
    expect(shares.rows.map((s) => s.state)).toEqual(['stopped', 'stopped'])
    const g = await guest('c')
    await tick(30_000)
    expect(g.shares()).toMatchObject([{ state: 'ready' }])
  })
  it('is stopped when the file is lost while sharing is on', async () => {
    await guest('a')
    fs.rmSync(file())
    await tick(30_000)
    expect(shares.rows).toMatchObject([{ state: 'stopped' }])
  })
  it('that cannot be stopped is tried again, until it is', async () => {
    await lose()
    shares.does.stop = () => false
    await book.start()
    shares.does = {}
    await tick(30_000)
    expect(shares.rows.map((s) => s.state + s.reason)).toEqual(['stoppednull', 'stoppednull'])
    await tick(30_000)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('that was ending is ended', async () => {
    await lose()
    shares.rows = [{ ...shares.rows[0], state: 'ending', deleteProfile: true }]
    await book.start()
    expect(shares.rows).toEqual([])
    expect(shares.end.mock.lastCall![1]).toEqual({ deleteProfile: true })
  })
  it('is left alone when the file is only broken: that is no list without them', async () => {
    await guest('a')
    fs.writeFileSync(file(), '{')
    await expect(book.start()).rejects.toThrow('sharing.storeBroken')
    expect(shares.rows).toMatchObject([{ state: 'ready' }])
  })
})

describe('resume', () => {
  it('starts the shares again', async () => {
    const g = await guest('a', 'b')
    await book.suspend(g.id)
    await book.resume(g.id)
    expect(may(g.token)).toBe('in')
    expect(g.shares().map((s) => s.state)).toEqual(['ready', 'ready'])
    shares.start.mockClear()
    await book.resume(g.id) // already
    expect(shares.start).not.toHaveBeenCalled()
  })
  it('while it is still being stopped: the last word counts', async () => {
    const g = await guest('a')
    shares.does.stop = shares.does.start = () => wait(3_000)
    const all = [book.suspend(g.id), book.resume(g.id)]
    await tick(20_000)
    await Promise.all(all)
    expect([may(g.token), g.shares()[0].state]).toEqual(['in', 'ready'])
    const more = [book.suspend(g.id), book.resume(g.id), book.suspend(g.id)]
    await tick(60_000)
    await Promise.all(more)
    expect([may(g.token), g.shares()[0].state]).toEqual(['suspended', 'stopped'])
  })
})

describe('the switch', () => {
  it('off stops everyone’s shares and changes no guest; on starts those of the active ones', async () => {
    const a = await guest('a')
    const b = await guest('b')
    await book.suspend(b.id)
    expect(await book.setOn(false)).toEqual({ stopped: true })
    expect(shares.rows.map((s) => s.state)).toEqual(['stopped', 'stopped'])
    expect(book.guests().map((g) => g.state)).toEqual(['active', 'suspended'])
    expect([may(a.token), may(b.token)]).toEqual(['refused', 'refused'])
    expect([book.isOn(), vi.getTimerCount() > 0 ? (await tick(30_000), vi.getTimerCount()) : 0]).toEqual([false, 0])
    await book.setOn(true)
    expect(shares.rows.map((s) => s.state)).toEqual(['ready', 'stopped'])
    expect([may(a.token), may(b.token)]).toEqual(['in', 'suspended'])
  })
  it('a quit while it is being turned on is made up for', async () => {
    const g = await guest('a')
    await book.setOn(false)
    shares.does.start = () => wait(1e9)
    void book.setOn(true)
    await tick()
    const old = shares.rows
    shares = new FakeShares()
    shares.rows = old
    restart()
    await book.start()
    expect(g.shares()).toMatchObject([{ state: 'ready' }])
  })
})

describe('the profiles that stay', () => {
  it('are remembered with whose they were, over a quit too', async () => {
    const g = await guest('a', 'b', 'c')
    const [a, b, c] = g.shares()
    await book.endShare(a.id, { deleteProfile: false })
    await book.endShare(b.id, { deleteProfile: true })
    const first = { profile: a.profile, sourceProfile: 'a', botName: 'a', guestName: 'Anna', endedAt: t }
    expect(book.kept()).toEqual([first])
    t += HOUR
    shares.does.end = () => wait(1e9)
    void book.revoke(g.id, { deleteProfile: false })
    await tick()
    expect(book.kept()).toEqual([first]) // the other is not ended yet
    shares.rows = []
    book.close()
    book = new GuestBook(new GuestStore(dir), shares, () => t, (p) => p.toUpperCase())
    await book.start()
    expect(book.guests()).toEqual([])
    expect(book.kept()).toEqual([first, { profile: c.profile, sourceProfile: 'c', botName: 'c', guestName: 'Anna', endedAt: t }])
    book.forgetKept(a.profile)
    book.forgetKept('nope')
    expect(book.kept().map((k) => k.profile)).toEqual([c.profile])
  })
  it('one deleted after all is forgotten', async () => {
    const g = await guest('a')
    const [a] = g.shares()
    shares.does.end = () => false
    await book.revoke(g.id, { deleteProfile: false })
    shares.does = {}
    await book.revoke(g.id, { deleteProfile: true })
    expect(shares.get(a.id)).toBeNull()
    expect(book.kept()).toEqual([])
  })
})

describe('what never comes to an end', () => {
  const LIMIT = 120_000
  const acts: [string, (id: string) => Promise<unknown>][] = [
    ['suspend', (id) => book.suspend(id)], ['revoke', (id) => book.revoke(id, { deleteProfile: false })], ['off', () => book.setOn(false)],
    ['endShare', (id) => book.endShare(book.sharesOf(id)[0].id, { deleteProfile: false })]
  ]
  it.each(acts)('%s answers that it is not stopped yet, and it is tried again', async (_n, act) => {
    const g = await guest('a')
    shares.does.stop = shares.does.end = () => new Promise(() => undefined)
    let said: unknown
    void act(g.id).then((r) => { said = r })
    await tick(LIMIT - 1)
    expect(said).toBeUndefined()
    await tick(1)
    expect(said).toEqual({ stopped: false })
    expect(book.guests()).toMatchObject([{ notStopped: true }])
    const tries = () => shares.stop.mock.calls.length + shares.end.mock.calls.length
    await tick(30_000)
    expect(tries()).toBe(2)
  })
  it('a share that is being made for ever does not hold up a suspend', async () => {
    shares.does.create = () => new Promise(() => undefined)
    const j = joined('a')
    void book.answer(j.request, true)
    await tick()
    let said: unknown
    void book.suspend(book.guests()[0].id).then((r) => { said = r })
    await tick(2 * LIMIT)
    expect(said).toEqual({ stopped: false })
  })
  it('nor does a broken file', async () => {
    const g = await guest('a')
    fs.writeFileSync(file(), '{')
    shares.does.stop = () => new Promise(() => undefined)
    const said: unknown[] = []
    for (const p of [book.suspend(g.id), book.setOn(false)]) void p.catch((e: Error) => said.push(e.message))
    await tick(LIMIT)
    expect(said).toHaveLength(2)
    await tick(60_000)
    expect(shares.stop).toHaveBeenCalledTimes(2) // and only one at a time
  })
  it('a try that was given up says nothing any more when it ends', async () => {
    const g = await guest('a')
    const text = fs.readFileSync(file(), 'utf8')
    const ends: ((r: { stopped: boolean }) => void)[] = []
    shares.stop.mockImplementation(() => new Promise((r) => { ends.push(r) }))
    void book.suspend(g.id)
    await tick(LIMIT)
    fs.writeFileSync(file(), '{')
    await tick(30_000)
    expect(ends).toHaveLength(2)
    ends[0]({ stopped: true })
    await tick(60_000)
    expect(ends).toHaveLength(2) // the newer one still runs
    fs.writeFileSync(file(), text)
    let said: unknown
    void book.suspend(g.id).then((r) => { said = r })
    await tick()
    expect(ends).toHaveLength(3)
    expect(said).toBeUndefined()
    for (const end of ends) end({ stopped: true })
    await tick()
    expect(said).toEqual({ stopped: true })
  })
})

describe('what is left over', () => {
  it('a name that did not reach the shares does, when it is given again', async () => {
    const g = await guest('a')
    shares.does.update = () => { throw new Error('x') }
    await expect(book.setGuest(g.id, { name: 'Paula' })).rejects.toThrow('x')
    shares.does = {}
    await book.setGuest(g.id, { name: 'Paula' })
    expect(g.shares()[0].guestName).toBe('Paula')
    shares.update.mockClear()
    await book.setGuest(g.id, { name: 'Paula' })
    expect(shares.update).not.toHaveBeenCalled()
  })
  it('resume does not hide a share that still could not be ended', async () => {
    const g = await guest('a', 'b')
    shares.does.end = () => false
    await book.endShare(g.shares()[0].id, { deleteProfile: false })
    await book.suspend(g.id)
    await book.resume(g.id)
    expect(book.guests()).toMatchObject([{ state: 'active', notStopped: true }])
    shares.does = {}
    await tick(30_000)
    expect(book.guests()).toMatchObject([{ notStopped: false }])
  })
  /** As when its making was put on record, but not that it was given up. */
  const halfMade = () => {
    shares.create.mockImplementationOnce(async (g, sourceProfile, rules, id = 'y') => {
      shares.rows = [...shares.rows, { ...rules, id, guestId: g.id, guestName: g.name, sourceProfile, profile: `share-${id}`, revision: 1, state: 'preparing', reason: null }]
      throw new Error('ENOSPC')
    })
    shares.does.end = () => false
  }
  it('a share that was half made is not made twice', async () => {
    halfMade()
    const g = await guest('a')
    await book.suspend(g.id)
    await book.resume(g.id)
    expect(g.shares()).toHaveLength(1)
    expect(book.sharesOf(g.id)).toHaveLength(1)
    shares.does = {}
    await tick(60_000) // now what was half made can be cleared away
    expect(book.sharesOf(g.id)).toMatchObject([{ state: 'stopped', sourceProfile: 'a' }])
    expect(await book.startShare(book.sharesOf(g.id)[0].id)).toMatchObject({ state: 'ready' })
    expect(book.sharesOf(g.id)).toHaveLength(1)
  })
  it.each([[null], ['x']])('also not when the app quits before it was cleared away (reason %s)', async (reason) => {
    halfMade()
    const g = await guest('a')
    const d = raw()
    d.guests[0].planned[0].reason = reason
    fs.writeFileSync(file(), JSON.stringify(d))
    restart()
    await book.start()
    expect(g.shares()).toHaveLength(1)
    shares.does = {}
    const used = g.shares()[0].id
    await tick(30_000)
    const [p] = book.sharesOf(g.id)
    expect(p).toMatchObject({ sourceProfile: 'a', state: 'stopped' })
    const made = await book.startShare(p.id)
    expect(made).toMatchObject({ state: 'ready' })
    expect(made.id).not.toBe(used)
    expect(book.sharesOf(g.id)).toHaveLength(1)
  })
  it('nor one that was added', async () => {
    const g = await guest('a')
    halfMade()
    await expect(book.addShare(g.id, 'b', RULES)).rejects.toThrow('ENOSPC')
    shares.does = {}
    await tick(30_000)
    await book.addShare(g.id, 'b', RULES)
    expect(g.shares().map((s) => s.sourceProfile)).toEqual(['a', 'b'])
  })
  it('the shares of nobody are looked for after a quit was made up for', async () => {
    await guest('a')
    book.close()
    fs.rmSync(file())
    open()
    const order: string[] = []
    shares.recover.mockImplementation(async () => { order.push('recover') })
    shares.does.stop = () => { order.push('stop') }
    await book.start()
    expect(order).toEqual(['recover', 'stop'])
  })
  it.each([['revoke'], ['endShare']])('a profile that is to be deleted is, whatever is asked after (%s)', async (how) => {
    const g = await guest('a')
    const [s] = g.shares()
    const end = (deleteProfile: boolean) => (how === 'revoke' ? book.revoke(g.id, { deleteProfile }) : book.endShare(s.id, { deleteProfile }))
    shares.does.end = () => false
    await end(true)
    await end(false)
    expect(book.kept()).toEqual([])
    shares.does = {}
    if (how === 'endShare') await book.revoke(g.id, { deleteProfile: false })
    else await tick(30_000)
    expect(shares.end.mock.lastCall![1]).toEqual({ deleteProfile: true })
    expect([shares.rows, book.kept()]).toEqual([[], []])
  })
})

describe('expiry', () => {
  it('stops the shares and tells, once; a later date starts them again', async () => {
    const g = await guest('a')
    await book.setGuest(g.id, { expiresAt: t + HOUR })
    t += HOUR
    events = []
    await tick(30_000)
    expect(events).toContain('changed one')
    expect(shares.rows).toMatchObject([{ state: 'stopped' }])
    events = []
    await tick(120_000)
    expect(events).toEqual([])
    await book.setGuest(g.id, { expiresAt: null })
    expect([may(g.token), shares.rows[0].state]).toEqual(['in', 'ready'])
  })
  it('a date in the past ends access at once', async () => {
    const g = await guest('a')
    await book.setGuest(g.id, { expiresAt: t - 1 })
    expect([may(g.token), shares.rows[0].state]).toEqual(['expired', 'stopped'])
  })
  it('dead invites and requests leave the file', async () => {
    joined('a')
    inviteOf('b')
    t += DAY
    await book.expire()
    expect(raw()).toMatchObject({ invites: [], requests: [] })
  })
})

describe('a guest’s name and shares', () => {
  it('a new name reaches the shares', async () => {
    const g = await guest('a')
    await book.setGuest(g.id, { name: ' Paula ' })
    expect(book.guests()[0]).toMatchObject({ name: 'Paula', expiresAt: null })
    expect(shares.rows[0].guestName).toBe('Paula')
  })
  it('a share can be added, and one that cannot be made is not', async () => {
    const g = await guest('a')
    expect(await book.addShare(g.id, 'b', RULES)).toMatchObject({ sourceProfile: 'b', state: 'ready', guestName: 'Anna' })
    shares.does.create = () => { throw new LocalizedError('sharing.folderTaken') }
    await expect(book.addShare(g.id, 'c', RULES)).rejects.toThrow('sharing.folderTaken')
    expect(book.sharesOf(g.id)).toHaveLength(2)
  })
  it('a stopped one starts again when its rules are put right, and says what is wrong now', async () => {
    const g = await guest('a')
    const { id } = g.shares()[0]
    const stop = (reason: string) => { shares.rows = shares.rows.map((s) => ({ ...s, state: 'stopped', reason: encodeError(reason) })) }
    stop('sharing.folderMissing')
    expect(await book.updateShare(id, { ...RULES, dailyLimit: 3 })).toMatchObject({ state: 'ready', reason: null, dailyLimit: 3 })
    stop('sharing.folderMissing')
    shares.start.mockImplementationOnce(async () => { stop('sharing.mcpGone'); return shares.get(id)! })
    expect(await book.updateShare(id, RULES)).toMatchObject({ state: 'stopped', reason: encodeError('sharing.mcpGone') })
  })
  it('but not for a guest who may not come in, nor one that runs', async () => {
    const g = await guest('a')
    const { id } = g.shares()[0]
    await book.updateShare(id, { ...RULES, dailyLimit: 3 })
    await book.suspend(g.id)
    expect(await book.updateShare(id, RULES)).toMatchObject({ state: 'stopped' })
    expect(shares.start).not.toHaveBeenCalled()
  })
  it('nor one whose guest is suspended while the rules are being changed', async () => {
    const g = await guest('a')
    const { id } = g.shares()[0]
    shares.rows = shares.rows.map((s) => ({ ...s, state: 'stopped', reason: 'x' }))
    shares.does.update = () => wait(1000)
    const changed = book.updateShare(id, RULES)
    await tick(10)
    const suspended = book.suspend(g.id)
    await tick(1000)
    await Promise.all([changed, suspended])
    expect(shares.rows).toMatchObject([{ state: 'stopped' }])
    expect(shares.start).not.toHaveBeenCalled()
  })
  it('one added to a suspended guest does not run, and cannot be started', async () => {
    const g = await guest('a')
    await book.suspend(g.id)
    const s = await book.addShare(g.id, 'b', RULES)
    expect(s.state).toBe('stopped')
    await expect(book.startShare(s.id)).rejects.toThrow('sharing.guestStopped')
  })
  it('adding one while the guest is revoked leaves nothing', async () => {
    const g = await guest('a')
    shares.does.create = () => wait(60_000)
    const added = book.addShare(g.id, 'b', RULES).catch((e: Error) => e.message)
    const revoked = book.revoke(g.id, { deleteProfile: false })
    await tick(60_000)
    expect(await revoked).toEqual({ stopped: true })
    expect(await added).toContain('sharing.')
    expect([shares.rows, book.guests()]).toEqual([[], []])
  })
  it('one that could not be ended is tried again', async () => {
    const g = await guest('a')
    shares.does.end = () => false
    expect(await book.endShare(g.shares()[0].id, { deleteProfile: true })).toEqual({ stopped: false })
    expect(book.guests()).toMatchObject([{ state: 'active', notStopped: true }])
    shares.does = {}
    await tick(30_000)
    expect(shares.rows).toEqual([])
    expect(shares.end.mock.lastCall![1]).toEqual({ deleteProfile: true })
    expect(book.guests()).toMatchObject([{ state: 'active', notStopped: false }])
  })
})
