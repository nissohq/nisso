// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { decodeError } from '../../shared/i18n/errors'
import { runFirstTask, type FirstTaskDeps } from './first-task'

afterEach(() => vi.useRealTimers())

/** A fake ChatService: `create` opens `s1`; `onSubmit` runs inside submit (may emit synchronously). */
function fakeChat(onSubmit: (chat: EventEmitter, storedId: string) => void = () => {}) {
  const chat = new EventEmitter() as EventEmitter & Pick<FirstTaskDeps['chat'], 'create' | 'submit'>
  const order: string[] = []
  chat.create = vi.fn(async (profile?: string) => {
    order.push(`create ${profile}`)
    return { storedId: 's1', profile: 'default', title: null, rows: [], hasOlder: false, running: false } as never
  })
  chat.submit = vi.fn(async (storedId: string, text: string) => {
    order.push(`submit ${storedId} ${text} listeners=${chat.listenerCount('event')}`)
    onSubmit(chat, storedId)
    return { status: 'ok' }
  })
  return { chat, order }
}

const deps = (chat: EventEmitter): FirstTaskDeps => ({ chat: chat as unknown as FirstTaskDeps['chat'], createTask: vi.fn(), firstBoard: async () => null })

const codeOf = async (p: Promise<unknown>): Promise<string | null> => {
  try {
    await p
  } catch (e) {
    return decodeError(e)?.code ?? null
  }
  return null
}

describe('runFirstTask', () => {
  it('resolves on message.complete for its session only', async () => {
    const { chat } = fakeChat((c) => {
      setTimeout(() => {
        c.emit('event', { storedId: 'other', type: 'message.complete', payload: {} })
        c.emit('event', { storedId: 's1', type: 'message.delta', payload: { text: 'Hi' } })
      }, 5)
    })
    let settled = false
    const p = runFirstTask(deps(chat), 'Hello').then((r) => {
      settled = true
      return r
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(settled).toBe(false)
    chat.emit('event', { storedId: 's1', type: 'message.complete', payload: { text: 'Hi there' } })
    expect(await p).toEqual({ storedId: 's1' })
    expect(chat.listenerCount('event')).toBe(0)
  })

  it('subscribes before submitting', async () => {
    const { chat, order } = fakeChat((c, id) => c.emit('event', { storedId: id, type: 'message.complete', payload: {} }))
    expect(await runFirstTask(deps(chat), 'Hello')).toEqual({ storedId: 's1' })
    expect(order).toEqual(['create default', 'submit s1 Hello listeners=1'])
  })

  it('times out after 60 s with onboarding.noReply', async () => {
    vi.useFakeTimers()
    const { chat } = fakeChat()
    const p = codeOf(runFirstTask(deps(chat), 'Hello'))
    await vi.advanceTimersByTimeAsync(59_999)
    expect(chat.listenerCount('event')).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await p).toBe('onboarding.noReply')
    expect(chat.listenerCount('event')).toBe(0)
  })

  it('a submit failure is onboarding.firstTaskFailed and unsubscribes', async () => {
    const { chat } = fakeChat()
    chat.submit = vi.fn(async () => {
      throw new Error('socket closed')
    })
    expect(await codeOf(runFirstTask(deps(chat), 'Hello'))).toBe('onboarding.firstTaskFailed')
    expect(chat.listenerCount('event')).toBe(0)
  })

  it('an empty message is refused', async () => {
    const { chat } = fakeChat()
    expect(await codeOf(runFirstTask(deps(chat), '   '))).toBe('onboarding.firstTaskFailed')
    expect(chat.create).not.toHaveBeenCalled()
  })
})
