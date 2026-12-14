import { createUnreadStore } from './unread'

beforeEach(() => {
  localStorage.clear()
  vi.useFakeTimers({ toFake: ['Date'] })
})
afterEach(() => vi.useRealTimers())
const now = () => Math.floor(Date.now() / 1000)

test('activity before the first launch is not unread; newer activity is, until viewed', () => {
  const u = createUnreadStore()
  u.noteRows([
    { id: 'old', lastActive: now() - 100, profile: 'default' },
    { id: 'new', lastActive: now() + 5, profile: 'default' }
  ])
  expect([...u.getSnapshot().ids]).toEqual(['new'])
  expect(u.getSnapshot().profiles.has('default')).toBe(true)
  u.setViewing('new')
  expect(u.getSnapshot().ids.size).toBe(0)
  u.setViewing(null)
  expect(u.getSnapshot().ids.size).toBe(0)
})

test('a reply event marks a background session (and its bot) unread; the viewed one stays read', () => {
  const u = createUnreadStore()
  u.noteProfile('a', 'coder')
  u.setViewing('b')
  vi.setSystemTime(Date.now() + 1000)
  u.noteReply('a')
  u.noteReply('b')
  expect([...u.getSnapshot().ids]).toEqual(['a'])
  expect([...u.getSnapshot().profiles]).toEqual(['coder'])
})

test('seen marks persist across instances', () => {
  const u = createUnreadStore()
  u.noteReply('a')
  u.setViewing('a')
  u.setViewing(null)
  const v = createUnreadStore()
  v.noteRows([{ id: 'a', lastActive: now(), profile: 'default' }])
  expect(v.getSnapshot().ids.size).toBe(0)
})

test('what is forgotten leaves nothing behind, on the disk neither', () => {
  const s = createUnreadStore()
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 1000)
  s.noteProfile('remote:a:1', 'remote:a:b')
  s.noteProfile('remote:a:2', 'remote:a:b')
  s.setViewing('remote:a:1')
  s.setViewing(null)
  s.noteReply('remote:a:2')
  s.noteReply('s1')
  expect(s.getSnapshot().ids).toEqual(new Set(['remote:a:2', 's1']))
  s.forget((id) => id.startsWith('remote:a:'))
  expect(s.getSnapshot().ids).toEqual(new Set(['s1']))
  expect(JSON.stringify({ ...window.localStorage })).not.toContain('remote:a:')
  clock.mockRestore()
})
