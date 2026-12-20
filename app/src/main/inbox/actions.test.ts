// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { InboxActions } from './actions'
import { EngineHttpError } from '../engine-api/http'
import { actionsForItem, BUTTON_REPLY, type InboxItem } from '../../shared/inbox'
import { APP_NAMES } from '../../shared/coexist'
import { IDENTITY } from '../../shared/identity'
import { setCronHook } from '../../core/sync/guard'

const item = (kind: InboxItem['kind'] = 'approval'): InboxItem => ({
  key: 'kanban:main:t1', kind, title: 'T', who: 'bot', board: 'main', taskId: 't1', at: 1
})

function setup() {
  const calls: unknown[][] = []
  const http = { send: vi.fn(async (...a: unknown[]) => { calls.push(a); return {} }) }
  const store = { items: vi.fn((): InboxItem[] => []), resolve: vi.fn(), close: vi.fn(), snooze: vi.fn(), dismiss: vi.fn(), markSelfActed: vi.fn(), clearSelfActed: vi.fn(), markAnswered: vi.fn() }
  return { http, store, calls, actions: new InboxActions(http as never, store as never) }
}

describe('InboxActions', () => {
  it('approve patches status done then resolves', async () => {
    const { actions, calls, store } = setup()
    await actions.approve(item())
    expect(calls).toEqual([['PATCH', '/api/plugins/kanban/tasks/t1', { status: 'done', summary: `Approved in ${IDENTITY.productName}` }, { board: 'main' }]])
    expect(store.close).toHaveBeenCalledWith('kanban:main:t1', 'answered')
  })

  it('reject posts the note as a comment and patches status blocked with the fixed reason', async () => {
    const { actions, calls, store } = setup()
    await actions.reject(item(), ' Not needed ')
    expect(calls).toEqual([
      ['POST', '/api/plugins/kanban/tasks/t1/comments', { body: 'Not needed\n\nRespond to Anna in English.', author: APP_NAMES.commentAuthor }, { board: 'main' }],
      ['PATCH', '/api/plugins/kanban/tasks/t1', { status: 'blocked', block_reason: `Rejected in ${IDENTITY.productName}: Not needed` }, { board: 'main' }]
    ])
    expect(store.markSelfActed).toHaveBeenCalledWith('kanban:main:t1')
    expect(store.close).toHaveBeenCalledWith('kanban:main:t1', 'answered')
  })

  it('reject with an empty note uses only the fixed reason', async () => {
    const { actions, calls } = setup()
    await actions.reject(item(), '  ')
    expect(calls).toEqual([['PATCH', '/api/plugins/kanban/tasks/t1', { status: 'blocked', block_reason: `Rejected in ${IDENTITY.productName}` }, { board: 'main' }]])
  })

  it('unblock posts the comment then patches status ready and resolves', async () => {
    const { actions, calls, store } = setup()
    await actions.unblock(item('blocked'), 'Key added: x.hu')
    expect(calls).toEqual([
      ['POST', '/api/plugins/kanban/tasks/t1/comments', { body: 'Key added: x.hu\n\nRespond to Anna in English.', author: APP_NAMES.commentAuthor }, { board: 'main' }],
      ['PATCH', '/api/plugins/kanban/tasks/t1', { status: 'ready' }, { board: 'main' }]
    ])
    expect(store.close).toHaveBeenCalledWith('kanban:main:t1', 'answered')
  })

  it('approve posts a non-empty note before completing', async () => {
    const { actions, calls } = setup()
    await actions.approve(item(), 'Nice work')
    expect(calls[0]).toEqual(['POST', '/api/plugins/kanban/tasks/t1/comments', { body: 'Nice work\n\nRespond to Anna in English.', author: APP_NAMES.commentAuthor }, { board: 'main' }])
    expect(calls[1][0]).toBe('PATCH')
    expect(calls).toHaveLength(2)
  })

  it('approve rejects non-approval kinds without API call', async () => {
    const { actions, http } = setup()
    await expect(actions.approve(item('done'))).rejects.toThrow()
    expect(http.send).not.toHaveBeenCalled()
  })

  it('requestChanges posts comment before patching ready', async () => {
    const { actions, calls, store } = setup()
    await actions.requestChanges(item('blocked'), ' fix it')
    expect(calls[0]).toEqual(['POST', '/api/plugins/kanban/tasks/t1/comments', { body: 'fix it\n\nRespond to Anna in English.', author: APP_NAMES.commentAuthor }, { board: 'main' }])
    expect(calls[1]).toEqual(['PATCH', '/api/plugins/kanban/tasks/t1', { status: 'ready' }, { board: 'main' }])
    expect(store.close).toHaveBeenCalledWith('kanban:main:t1', 'answered')
  })

  it('requestChanges on a stuck item records the answer under the kanban key', async () => {
    const { actions, store } = setup()
    await actions.requestChanges({ ...item('stuck'), key: 'stuck:main:t1' }, 'fix it')
    expect(store.markAnswered).toHaveBeenCalledWith('kanban:main:t1', 'fix it')
  })

  it('empty requestChanges text is rejected without API call', async () => {
    const { actions, http, store } = setup()
    await expect(actions.requestChanges(item(), '   ')).rejects.toThrow()
    expect(http.send).not.toHaveBeenCalled()
    expect(store.resolve).not.toHaveBeenCalled()
    expect(store.close).not.toHaveBeenCalled()
  })

  it('api 409 surfaces error and keeps item', async () => {
    const { actions, http, store } = setup()
    http.send.mockRejectedValueOnce(new EngineHttpError(409, JSON.stringify({ detail: 'refused transition' })))
    await expect(actions.approve(item())).rejects.toThrow(/409.*refused transition/)
    expect(store.resolve).not.toHaveBeenCalled()
    expect(store.close).not.toHaveBeenCalled()
  })

  it('patch failure after comment keeps item', async () => {
    const { actions, http, store } = setup()
    http.send.mockResolvedValueOnce({}).mockRejectedValueOnce(new EngineHttpError(409, ''))
    await expect(actions.requestChanges(item(), 'x')).rejects.toThrow(/409/)
    expect(store.resolve).not.toHaveBeenCalled()
    expect(store.close).not.toHaveBeenCalled()
  })

  it('approve marks the item self-acted before the PATCH (its completed echo is swallowed)', async () => {
    const { actions, http, store } = setup()
    http.send.mockImplementationOnce(async () => {
      expect(store.markSelfActed).toHaveBeenCalledWith('kanban:main:t1')
      return {}
    })
    await actions.approve(item())
    expect(store.clearSelfActed).not.toHaveBeenCalled()
  })

  it('requestChanges marks self-acted before PATCH ready, not before the comment', async () => {
    const { actions, http, store } = setup()
    http.send
      .mockImplementationOnce(async () => {
        expect(store.markSelfActed).not.toHaveBeenCalled()
        return {}
      })
      .mockImplementationOnce(async () => {
        expect(store.markSelfActed).toHaveBeenCalledWith('kanban:main:t1')
        return {}
      })
    await actions.requestChanges(item(), 'x')
  })

  it.each(['blocked', 'failed'] as const)('requestChanges on a %s item never marks self-acted (PATCH ready emits unblocked)', async (kind) => {
    const { actions, store } = setup()
    await actions.requestChanges(item(kind), 'x')
    expect(store.markSelfActed).not.toHaveBeenCalled()
  })

  it('a failed PATCH clears the self-acted mark', async () => {
    const { actions, http, store } = setup()
    http.send.mockRejectedValueOnce(new EngineHttpError(409, ''))
    await expect(actions.approve(item())).rejects.toThrow()
    expect(store.clearSelfActed).toHaveBeenCalledWith('kanban:main:t1')
  })

  it('approve on a vanished task (404) resolves the item without error', async () => {
    const { actions, http, store } = setup()
    http.send.mockRejectedValueOnce(new EngineHttpError(404, '{"detail":"not found"}'))
    await expect(actions.approve(item())).resolves.toBeUndefined()
    expect(store.resolve).toHaveBeenCalledWith('kanban:main:t1')
    expect(store.clearSelfActed).toHaveBeenCalledWith('kanban:main:t1')
  })

  it('requestChanges on a vanished task (404 on the comment) resolves without error', async () => {
    const { actions, http, store } = setup()
    http.send.mockRejectedValueOnce(new EngineHttpError(404, ''))
    await expect(actions.requestChanges(item('blocked'), 'x')).resolves.toBeUndefined()
    expect(http.send).toHaveBeenCalledTimes(1)
    expect(store.resolve).toHaveBeenCalledWith('kanban:main:t1')
  })

  it('requestChanges 404 on the PATCH resolves without error', async () => {
    const { actions, http, store } = setup()
    http.send.mockResolvedValueOnce({}).mockRejectedValueOnce(new EngineHttpError(404, ''))
    await expect(actions.requestChanges(item(), 'x')).resolves.toBeUndefined()
    expect(store.resolve).toHaveBeenCalledWith('kanban:main:t1')
  })

  it('markRead dismisses', () => {
    const { actions, store } = setup()
    actions.markRead(item('done'))
    expect(store.dismiss).toHaveBeenCalledWith('kanban:main:t1')
  })

  it('markRead accepts an escalated failed item (read is offered) and refuses blocked', () => {
    const { actions, store } = setup()
    const esc: InboxItem = { ...item('failed'), taskId: undefined, escalated: true }
    expect(actionsForItem(esc)).toContain('read')
    actions.markRead(esc)
    expect(store.dismiss).toHaveBeenCalledWith('kanban:main:t1')
    expect(() => actions.markRead(item('blocked'))).toThrow('⟦inbox.cannotHide⟧{}')
  })

  it('markRead refuses a to-do', () => {
    const { actions, store } = setup()
    expect(() => actions.markRead(item('approval'))).toThrow('⟦inbox.cannotHide⟧{}')
    expect(store.dismiss).not.toHaveBeenCalled()
  })

  it('approve leaves the item closed as answered, not resolved', async () => {
    const { actions, store } = setup()
    await actions.approve(item())
    expect(store.close).toHaveBeenCalledWith('kanban:main:t1', 'answered')
    expect(store.resolve).not.toHaveBeenCalled()
  })

  it('requestChanges accepts a stuck item', async () => {
    const { actions, calls } = setup()
    await actions.requestChanges(item('stuck'), 'fix it')
    expect(calls[1]).toEqual(['PATCH', '/api/plugins/kanban/tasks/t1', { status: 'ready' }, { board: 'main' }])
  })

  it('answerBlocked comments, readies and closes as answered', async () => {
    const { actions, calls, store } = setup()
    await actions.answerBlocked(item('blocked'), ' yes ')
    expect(calls).toEqual([
      ['POST', '/api/plugins/kanban/tasks/t1/comments', { body: 'yes\n\nRespond to Anna in English.', author: APP_NAMES.commentAuthor }, { board: 'main' }],
      ['PATCH', '/api/plugins/kanban/tasks/t1', { status: 'ready' }, { board: 'main' }]
    ])
    expect(store.close).toHaveBeenCalledWith('kanban:main:t1', 'answered')
    await expect(actions.answerBlocked(item('blocked'), ' ')).rejects.toThrow()
  })

  it('closeWithoutAnswer on blocked posts the fixed comment then PATCH ready and closes', async () => {
    const { actions, calls, store } = setup()
    await actions.closeWithoutAnswer(item('blocked'))
    expect(calls).toEqual([
      ['POST', '/api/plugins/kanban/tasks/t1/comments', { body: InboxActions.NO_ANSWER_TEXT, author: APP_NAMES.commentAuthor }, { board: 'main' }],
      ['PATCH', '/api/plugins/kanban/tasks/t1', { status: 'ready' }, { board: 'main' }]
    ])
    expect(store.close).toHaveBeenCalledWith('kanban:main:t1', 'no-answer')
  })

  it('closeWithoutAnswer returns false (and resolves) when the task is gone', async () => {
    const { actions, http, store } = setup()
    http.send.mockRejectedValueOnce(new EngineHttpError(404, ''))
    expect(await actions.closeWithoutAnswer(item('blocked'))).toBe(false)
    expect(store.resolve).toHaveBeenCalledWith('kanban:main:t1')
  })

  it('a question that came while the one before was being closed stays open', async () => {
    const { actions, store } = setup()
    const ask = (askId: string): InboxItem => ({ key: 'ask:p:p', kind: 'ask', title: 'T', who: 'p', at: 1, ask: { askId, profile: 'p', question: 'q', expectsAnswer: true } })
    actions.onAskClose = vi.fn(async () => {})
    store.items.mockReturnValue([ask('a2'), { ...item('blocked'), at: 2 }])
    expect(await actions.closeWithoutAnswer(ask('a1'))).toBe(true)
    expect(await actions.closeWithoutAnswer(item('blocked'))).toBe(true)
    expect(store.close).not.toHaveBeenCalled()
    await actions.closeWithoutAnswer(ask('a2'))
    expect(store.close).toHaveBeenCalledExactlyOnceWith('ask:p:p', 'no-answer')
  })

  it('closeWithoutAnswer refuses an approval', async () => {
    const { actions, http, store } = setup()
    await expect(actions.closeWithoutAnswer(item('approval'))).rejects.toThrow()
    expect(http.send).not.toHaveBeenCalled()
    expect(store.close).not.toHaveBeenCalled()
  })

  it('chat-approval close sends deny, a clarify sends {}', async () => {
    const http = { send: vi.fn() }
    const store = { resolve: vi.fn(), close: vi.fn(), snooze: vi.fn(), dismiss: vi.fn(), markSelfActed: vi.fn(), clearSelfActed: vi.fn(), markAnswered: vi.fn() }
    const respond = vi.fn()
    const actions = new InboxActions(http as never, store as never, { respond })
    const ci = (method: string): InboxItem => ({ key: 'chat:s:r1', kind: 'chat-approval', title: 'T', who: 'bot', at: 1, requestId: 'r1', request: { method } })
    await actions.closeWithoutAnswer(ci('approval'))
    expect(respond).toHaveBeenLastCalledWith('r1', { choice: 'deny' })
    await actions.closeWithoutAnswer(ci('clarify'))
    expect(respond).toHaveBeenLastCalledWith('r1', {})
    const withQs: InboxItem = { ...ci('clarify'), request: { method: 'clarify', questions: [{ id: 'q1', question: 'A?' }, { id: 'q2', question: 'B?' }] } }
    await actions.closeWithoutAnswer(withQs)
    expect(respond).toHaveBeenLastCalledWith('r1', { answers: { q1: InboxActions.NO_ANSWER_TEXT, q2: InboxActions.NO_ANSWER_TEXT }, outcome: 'submitted' })
    expect(store.close).toHaveBeenCalledWith('chat:s:r1', 'no-answer')
    expect(http.send).not.toHaveBeenCalled()
  })

  it('a failing chat respond keeps the item', async () => {
    const store = { resolve: vi.fn(), close: vi.fn() }
    const actions = new InboxActions({ send: vi.fn() } as never, store as never, { respond: () => { throw new Error('gone') } })
    await expect(actions.closeWithoutAnswer({ key: 'c', kind: 'chat-approval', title: 'T', who: 'b', at: 1, requestId: 'r', request: { method: 'approval' } })).rejects.toThrow('gone')
    expect(store.close).not.toHaveBeenCalled()
  })

  it('ask close: unset throws Not supported, set delegates', async () => {
    const { actions, store } = setup()
    const ask: InboxItem = { key: 'ask:p:t', kind: 'ask', title: 'T', who: 'b', at: 1, ask: { askId: 'a', profile: 'p', question: 'q', expectsAnswer: true } }
    await expect(actions.closeWithoutAnswer(ask)).rejects.toThrow('⟦inbox.unsupported⟧{}')
    expect(store.close).not.toHaveBeenCalled()
    actions.onAskClose = vi.fn(async () => {})
    await actions.closeWithoutAnswer(ask)
    expect(actions.onAskClose).toHaveBeenCalledWith(ask)
    expect(store.close).toHaveBeenCalledWith('ask:p:t', 'no-answer')
  })

  it('snooze delegates to the store', () => {
    const { actions, store } = setup()
    actions.snooze(item(), 123)
    expect(store.snooze).toHaveBeenCalledWith('kanban:main:t1', 123)
  })

  it('restartStuck reclaims a running task and readies a blocked one', async () => {
    const { actions, calls, store } = setup()
    const st = (status: string): InboxItem => ({ ...item('stuck'), stuck: { kind: 'k', severity: 'error', detail: 'd', status, more: 0 } })
    await actions.restartStuck(st('running'))
    expect(calls[0].slice(0, 2)).toEqual(['POST', '/api/plugins/kanban/tasks/t1/reclaim'])
    await actions.restartStuck(st('blocked'))
    expect(calls[1]).toEqual(['PATCH', '/api/plugins/kanban/tasks/t1', { status: 'ready' }, { board: 'main' }])
    expect(store.close).toHaveBeenCalledTimes(2)
  })

  it('releaseStuck archives, falls back to blocked on 400', async () => {
    const { actions, calls, http, store } = setup()
    await actions.releaseStuck(item('stuck'))
    expect(calls[0]).toEqual(['PATCH', '/api/plugins/kanban/tasks/t1', { status: 'archived' }, { board: 'main' }])
    expect(store.close).toHaveBeenLastCalledWith('kanban:main:t1', 'released')
    http.send.mockRejectedValueOnce(new EngineHttpError(400, ''))
    await actions.releaseStuck(item('stuck'))
    expect(calls[calls.length - 1]).toEqual(['PATCH', '/api/plugins/kanban/tasks/t1', { status: 'blocked', block_reason: 'Released by Anna' }, { board: 'main' }])
    http.send.mockRejectedValueOnce(new EngineHttpError(500, ''))
    await expect(actions.releaseStuck(item('stuck'))).rejects.toThrow(/500/)
    for (const status of [401, 403, 429]) {
      const n = http.send.mock.calls.length
      http.send.mockRejectedValueOnce(new EngineHttpError(status, ''))
      await expect(actions.releaseStuck(item('stuck'))).rejects.toThrow()
      expect(http.send.mock.calls.length).toBe(n + 1)
    }
    http.send.mockRejectedValueOnce(new EngineHttpError(409, ''))
    await actions.releaseStuck(item('stuck'))
    expect(calls[calls.length - 1][2]).toMatchObject({ status: 'blocked' })
  })

  it('releaseStuck fallback marks the kanban key as self-acted before the blocked PATCH', async () => {
    const { actions, http, store } = setup()
    const order: string[] = []
    store.markSelfActed.mockImplementation(() => void order.push('mark'))
    http.send.mockRejectedValueOnce(new EngineHttpError(400, ''))
    http.send.mockImplementation(async (...a: unknown[]) => { order.push((a[2] as { status: string }).status); return {} })
    await actions.releaseStuck({ ...item('stuck'), key: 'stuck:main:t1' })
    expect(store.markSelfActed).toHaveBeenCalledWith('kanban:main:t1')
    expect(order).toEqual(['mark', 'blocked'])
  })

  it('actionsFor maps kinds to buttons per table', () => {
    expect(actionsForItem(item('approval'))).toEqual(['approve', 'changes', 'reject', 'snooze'])
    expect(actionsForItem(item('blocked'))).toEqual(['answer', 'reject', 'snooze', 'close'])
    expect(actionsForItem(item('failed'))).toEqual(['changes', 'snooze'])
    expect(actionsForItem(item('done'))).toEqual(['read'])
    expect(actionsForItem(item('cron'))).toEqual(['read'])
  })

  it('records the sent text as the answer; empty text becomes the button marker; failures record nothing', async () => {
    const a = setup()
    await a.actions.requestChanges(item(), ' Fix it')
    expect(a.store.markAnswered).toHaveBeenCalledWith('kanban:main:t1', 'Fix it')
    await a.actions.reject(item(), '  ')
    expect(a.store.markAnswered).toHaveBeenLastCalledWith('kanban:main:t1', BUTTON_REPLY)
    await a.actions.unblock(item('blocked'), 'Key added')
    expect(a.store.markAnswered).toHaveBeenLastCalledWith('kanban:main:t1', 'Key added')
    await a.actions.approve(item(), 'You go live later')
    expect(a.store.markAnswered).toHaveBeenLastCalledWith('kanban:main:t1', 'You go live later')
    const n = a.store.markAnswered.mock.calls.length
    await a.actions.approve(item())
    expect(a.store.markAnswered).toHaveBeenCalledTimes(n)
    const bad = setup()
    bad.http.send.mockRejectedValueOnce(new EngineHttpError(500, '{}'))
    await expect(bad.actions.reject(item(), 'x')).rejects.toThrow()
    expect(bad.store.markAnswered).not.toHaveBeenCalled()
  })
})

describe('a missed run (spec 2026-12-18 decision 3)', () => {
  const missed: InboxItem = { key: 'cron-missed:kuto/m1', kind: 'cronMissed', title: 'T', who: 'cron', at: 1, cronMissed: { profile: 'kuto', uid: 'm1', due: 1_000, home: 'mac' } }
  const hook = () => ({ elsewhere: vi.fn(() => null), homeOf: vi.fn(() => null), ownerPause: vi.fn(() => false), move: vi.fn(async () => {}), runHere: vi.fn(async () => {}), moveHere: vi.fn(async () => {}) })

  it('run here once and move here go to the sync by the job\'s uid, not through the cron screens (a job this machine cannot hold has no id here), and close the item', async () => {
    const { actions, store, calls } = setup()
    const h = hook()
    setCronHook(h)
    try {
      await actions.runHere(missed)
      expect(h.runHere).toHaveBeenCalledWith('kuto', 'm1')
      await actions.moveHere(missed)
      expect(h.moveHere).toHaveBeenCalledWith('kuto', 'm1')
      expect(store.close).toHaveBeenCalledTimes(2)
      expect(store.close).toHaveBeenCalledWith('cron-missed:kuto/m1', 'answered')
      expect(calls).toEqual([])
      // Not on another item.
      await expect(actions.runHere(item())).rejects.toThrow('⟦inbox.unsupported⟧{}')
      await expect(actions.moveHere(item())).rejects.toThrow('⟦inbox.unsupported⟧{}')
      // A failure keeps the item.
      h.runHere.mockRejectedValueOnce(new Error('away'))
      await expect(actions.runHere(missed)).rejects.toThrow('away')
      expect(store.close).toHaveBeenCalledTimes(2)
    } finally {
      setCronHook(null)
    }
  })

  it('without a paired machine: refused as unpaired', async () => {
    const { actions } = setup()
    await expect(actions.runHere(missed)).rejects.toThrow('⟦cron.move.unpaired⟧{}')
    await expect(actions.moveHere(missed)).rejects.toThrow('⟦cron.move.unpaired⟧{}')
  })

  it('a share\'s job is nobody\'s to run or move here', async () => {
    const { actions } = setup()
    const h = hook()
    setCronHook(h)
    try {
      await expect(actions.runHere({ ...missed, cronMissed: { ...missed.cronMissed!, profile: 'share-0123456789abcdef' } })).rejects.toThrow()
      expect(h.runHere).not.toHaveBeenCalled()
    } finally {
      setCronHook(null)
    }
  })
})
