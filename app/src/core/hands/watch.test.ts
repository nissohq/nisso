// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { StateFile } from '../../main/state-file'
import { createHandsWatch, WAITING_FOR_MAC } from './watch'

interface Task {
  board: string
  id: string
  status: string
  assignee: string
}

function fakeKanban(tasks: Task[]) {
  const calls: string[] = []
  return {
    calls,
    tasks,
    kanban: {
      tasksFor: async (bots: string[]) => tasks.filter((t) => bots.includes(t.assignee)).map(({ board, id, status }) => ({ board, id, status })),
      setBlocked: async (b: string, id: string, reason: string) => {
        calls.push(`blocked ${b}/${id} ${reason}`)
        tasks.find((t) => t.id === id)!.status = 'blocked'
      },
      setReady: async (b: string, id: string) => {
        calls.push(`ready ${b}/${id}`)
        tasks.find((t) => t.id === id)!.status = 'ready'
      }
    }
  }
}

function fakeInbox() {
  const raised = new Set<string>()
  return { raised, inbox: { raise: (k: string) => void raised.add(k), clear: (k: string) => void raised.delete(k) } }
}

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
function store(): StateFile {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'hands-watch-'))
  dirs.push(d)
  return new StateFile(join(d, 'hands-watch.json'))
}

const seed = (): Task[] => [
  { board: 'main', id: 't1', status: 'running', assignee: 'coder' },
  { board: 'main', id: 't2', status: 'ready', assignee: 'coder' },
  { board: 'main', id: 't3', status: 'blocked', assignee: 'coder' },
  { board: 'side', id: 't4', status: 'todo', assignee: 'coder' },
  { board: 'main', id: 't5', status: 'running', assignee: 'researcher' }
]

describe('hands watch', () => {
  it('watch blocks hands-bot tasks when the Mac goes away and resumes only those', async () => {
    let up = true
    const k = fakeKanban(seed())
    const ib = fakeInbox()
    const w = createHandsWatch({ probe: async () => up, kanban: k.kanban, handsBots: () => ['coder'], inbox: ib.inbox, store: store() })
    await w.tick()
    expect(k.calls).toEqual([])
    up = false
    await w.tick()
    expect(k.calls).toEqual([`blocked main/t1 ${WAITING_FOR_MAC}`, `blocked main/t2 ${WAITING_FOR_MAC}`])
    expect(ib.raised.has('homebase:macOffline')).toBe(true)
    await w.tick()
    expect(k.calls).toHaveLength(2)
    up = true
    await w.tick()
    expect(k.calls.slice(2)).toEqual(['ready main/t1', 'ready main/t2'])
    expect(ib.raised.size).toBe(0)
    expect(k.tasks.find((t) => t.id === 't3')!.status).toBe('blocked')
    await w.tick()
    expect(k.calls).toHaveLength(4)
  })

  it('non-hands bots are untouched', async () => {
    const k = fakeKanban(seed())
    const w = createHandsWatch({ probe: async () => false, kanban: k.kanban, handsBots: () => ['coder'], inbox: fakeInbox().inbox, store: store() })
    await w.tick()
    expect(k.tasks.find((t) => t.id === 't5')!.status).toBe('running')
    expect(k.calls.some((c) => c.includes('t5'))).toBe(false)
  })

  it('watch survives a restart', async () => {
    const s = store()
    const k = fakeKanban(seed())
    const ib = fakeInbox()
    await createHandsWatch({ probe: async () => false, kanban: k.kanban, handsBots: () => ['coder'], inbox: ib.inbox, store: s }).tick()
    // A new process: same store file, the Mac is back.
    const s2 = new StateFile(s.path)
    await createHandsWatch({ probe: async () => true, kanban: k.kanban, handsBots: () => ['coder'], inbox: ib.inbox, store: s2 }).tick()
    expect(k.calls.filter((c) => c.startsWith('ready'))).toEqual(['ready main/t1', 'ready main/t2'])
    expect(ib.raised.size).toBe(0)
  })

  it('a task that starts while the Mac is away is blocked too, and a probe error counts as away', async () => {
    const k = fakeKanban(seed())
    let mode: 'down' | 'err' | 'up' = 'down'
    const w = createHandsWatch({
      probe: async () => {
        if (mode === 'err') throw new Error('x')
        return mode === 'up'
      },
      kanban: k.kanban,
      handsBots: () => ['coder'],
      inbox: fakeInbox().inbox,
      store: store()
    })
    await w.tick()
    k.tasks.find((t) => t.id === 't4')!.status = 'ready'
    mode = 'err'
    await w.tick()
    mode = 'up'
    await w.tick()
    expect(k.calls.filter((c) => c.startsWith('ready'))).toEqual(['ready main/t1', 'ready main/t2', 'ready side/t4'])
  })

  it('start and stop drive the timer', async () => {
    let n = 0
    const w = createHandsWatch({ probe: async () => (n++, true), kanban: fakeKanban([]).kanban, handsBots: () => [], inbox: fakeInbox().inbox, store: store(), everyMs: 5 })
    w.start()
    await new Promise((r) => setTimeout(r, 30))
    w.stop()
    const seen = n
    expect(seen).toBeGreaterThan(0)
    await new Promise((r) => setTimeout(r, 20))
    expect(n).toBe(seen)
  })
})
