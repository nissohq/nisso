import { backTo, docEmbedHash, docOf, docRoute, goBack, isRoot, parseDocEmbed, parseHash, pushRoute, replaceRoute, toHash, type MobileRoute } from './routes'

describe('mobile routes', () => {
  const routes: MobileRoute[] = [
    { tab: 'home' },
    { tab: 'inbox' },
    { tab: 'inbox', item: 'kanban:main:t1' },
    { tab: 'chat' },
    { tab: 'chat', profile: 'default', session: 's1' },
    { tab: 'chat', profile: 'alfa' },
    { tab: 'bots' },
    { tab: 'bots', bot: 'alfa bot' },
    { tab: 'bots', bot: 'a/b', view: 'chat' },
    { tab: 'bots', bot: 'a', view: 'chat', session: 's/1 2' },
    { tab: 'bots', bot: 'a', view: 'chat', session: 'new' },
    { tab: 'bots', bot: 'a', view: 'runs', session: 'r1' },
    { tab: 'bots', bot: 'a', view: 'runs' },
    { tab: 'bots', bot: 'a', view: 'settings' },
    { tab: 'more' },
    { tab: 'more', section: 'kanban' },
    { tab: 'more', section: 'files', path: ['a b', 'c/d', 'e.md'] },
    { tab: 'more', section: 'settings' }
  ]
  it.each(routes)('round-trips %j', (r) => {
    expect(parseHash(toHash(r))).toEqual(r)
  })
  it('formats', () => {
    expect(toHash({ tab: 'chat', profile: 'default', session: 's1' })).toBe('#/chat/default/s1')
    expect(toHash({ tab: 'chat', profile: 'default' })).toBe('#/chat/default/new')
  })
  it.each(['#/bots', '#/bots/a', '#/bots/a%20b/chat', '#/bots/a/chat/s%2F1', '#/bots/a/chat/new', '#/bots/a/runs/r1', '#/bots/a/settings', '#/more', '#/more/cron', '#/more/files/a%20b/c%2Fd'])(
    'hash %s round-trips',
    (h) => {
      expect(toHash(parseHash(h))).toBe(h)
    }
  )
  it('the route survives a reload with accents and spaces in the path', () => {
    const path = '/Users/anna/Documents/Nisso/Façade plan/à la ñ #1 & 50%.md'
    const r = docRoute(path)
    expect(r).toEqual({ tab: 'more', section: 'files', path: ['doc', path] })
    // A reload reads the address back as the browser keeps it.
    const kept = new URL(`https://mac.ts.net/${toHash(r)}`).hash
    expect(docOf(parseHash(kept))).toBe(path)
    expect(parseHash(kept)).toEqual(r)
    expect(parseDocEmbed(new URL(`https://mac.ts.net/${docEmbedHash(path)}`).hash)).toBe(path)
    expect(docOf({ tab: 'more', section: 'files' })).toBeNull()
    expect(parseDocEmbed('#/more/files')).toBeNull()
  })
  it('falls back to the tab root on unknown values', () => {
    expect(parseHash('#/bots/a/zzz')).toEqual({ tab: 'bots', bot: 'a' })
    expect(parseHash('#/more/nope')).toEqual({ tab: 'more' })
  })
  it('unknown goes to Home', () => {
    for (const h of ['', '#/nope', '#/goals']) expect(parseHash(h)).toEqual({ tab: 'home' })
  })
  it('encodes a session id with a slash', () => {
    const r: MobileRoute = { tab: 'chat', profile: 'p', session: 'a/b c' }
    expect(toHash(r)).toBe('#/chat/p/a%2Fb%20c')
    expect(parseHash(toHash(r))).toEqual(r)
  })
})

describe('isRoot', () => {
  it.each(['#/home', '#/inbox', '#/bots', '#/more'])('%s has the bottom bar', (h) => expect(isRoot(parseHash(h))).toBe(true))
  it.each(['#/inbox/k', '#/chat', '#/chat/default/new', '#/chat/default/s1', '#/bots/a', '#/more/cron'])('%s fills the screen', (h) => expect(isRoot(parseHash(h))).toBe(false))
})

describe('pushRoute / backTo', () => {
  const settle = (hash: string) => vi.waitFor(() => expect(window.location.hash).toBe(hash))
  afterEach(() => {
    window.location.hash = ''
  })

  it('backTo the parent the entry was pushed from pops it (forward returns)', async () => {
    window.location.hash = '#/more/cron/runs'
    pushRoute({ tab: 'more', section: 'cron', path: ['runs', 'x1'] })
    expect(window.location.hash).toBe('#/more/cron/runs/x1')
    backTo({ tab: 'more', section: 'cron', path: ['runs'] })
    await settle('#/more/cron/runs')
    window.history.forward()
    await settle('#/more/cron/runs/x1')
  })

  it('backTo another parent replaces the entry; pushRoute to the current hash is a no-op', async () => {
    window.location.hash = '#/more/cron/runs'
    pushRoute({ tab: 'more', section: 'cron', path: ['runs', 'x1'] })
    const len = window.history.length
    pushRoute({ tab: 'more', section: 'cron', path: ['runs', 'x1'] })
    expect(window.history.length).toBe(len)
    backTo({ tab: 'more' })
    await settle('#/more')
    expect(window.history.length).toBe(len)
  })

  it('goBack returns to wherever the entry came from, also after a new conversation got its id', async () => {
    window.location.hash = '#/home'
    pushRoute({ tab: 'chat', profile: 'nim' })
    replaceRoute({ tab: 'chat', profile: 'nim', session: 's1' })
    expect(window.location.hash).toBe('#/chat/nim/s1')
    goBack({ tab: 'inbox' })
    await settle('#/home')
  })

  it('goBack goes to the fallback when the entry was opened directly', async () => {
    window.location.hash = '#/chat/nim/s1'
    window.history.replaceState(null, '')
    goBack({ tab: 'home' })
    await settle('#/home')
  })
})

describe('a new conversation with its project', () => {
  it('keeps the project in the address', () => {
    const r: MobileRoute = { tab: 'chat', profile: 'neo', project: 'p_1' }
    expect(toHash(r)).toBe('#/chat/neo/new/p_1')
    expect(parseHash('#/chat/neo/new/p_1')).toEqual(r)
  })

  it('a stored conversation has none in its address', () => {
    expect(toHash({ tab: 'chat', profile: 'neo', session: 's1', project: 'p_1' })).toBe('#/chat/neo/s1')
    expect(parseHash('#/chat/neo/new')).toEqual({ tab: 'chat', profile: 'neo' })
  })

  it('a proposal item from a notification', () => {
    expect(parseHash('#/inbox/project%3App_1')).toEqual({ tab: 'inbox', item: 'project:pp_1' })
  })
})
