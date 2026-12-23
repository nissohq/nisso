// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { machineWork } from './machine-work'

const tick = () => new Promise((r) => setTimeout(r, 5))

it('gives the newest conversations and the open tasks, read again only when they are old', async () => {
  let now = 0
  let fail = false
  const onChange = vi.fn()
  const sessions = vi.fn(async (profile: string) => {
    if (fail) throw new Error('down')
    return { sessions: [{ id: `${profile}1`, title: null, preview: 'hi\n you', lastActive: profile === 'anna' ? 9 : 3, source: null, profile }] }
  })
  const task = (id: string) => ({ id, title: id, status: '', assignee: 'anna' })
  const work = machineWork(
    { profiles: () => ['default', 'anna'], sessions, boards: async () => [{ slug: 'b', name: 'B' }] as never, board: async () => ({ columns: [{ name: 'running', tasks: [task('x')] }, { name: 'done', tasks: [task('y')] }] }) as never },
    { now: () => now, onChange }
  )
  expect(work()).toBeNull()
  await tick()
  expect(work()).toEqual({
    sessions: [{ id: 'anna1', profile: 'anna', title: 'hi you', at: 9 }, { id: 'default1', profile: 'default', title: 'hi you', at: 3 }],
    tasks: [{ board: 'b', id: 'x', title: 'x', status: 'running', assignee: 'anna' }]
  })
  expect(sessions).toHaveBeenCalledTimes(2)
  now = 60_000
  fail = true
  const had = work()
  await tick()
  expect(work()).toBe(had)
  expect(sessions).toHaveBeenCalledTimes(4)
  expect(onChange).toHaveBeenCalledTimes(1)
})
