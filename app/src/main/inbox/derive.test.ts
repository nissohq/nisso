// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { deriveFromKanban } from './derive'
import type { KanbanEvent } from './kanban-feed'
import { SIGNAL_FENCE } from '../../shared/signals'

const ev = (kind: string, payload: Record<string, unknown> | null = null, id = 1): KanbanEvent => ({
  id, task_id: 't1', run_id: null, kind, payload, created_at: 100, board: 'main'
})

describe('deriveFromKanban', () => {
  it('review_requested creates approval item keyed kanban:<board>:<task>', () => {
    const r = deriveFromKanban(ev('review_requested', null, 7), 'Address', 'bot')
    expect(r?.upsert).toMatchObject({
      key: 'kanban:main:t1', kind: 'approval', title: 'Address', who: 'bot',
      board: 'main', taskId: 't1', at: 100, sourceEventId: 7
    })
  })
  it('blocked carries payload.reason as summary', () => {
    expect(deriveFromKanban(ev('blocked', { reason: 'password needed' }), 'T', 'a')?.upsert)
      .toMatchObject({ kind: 'blocked', summary: 'password needed' })
    expect(deriveFromKanban(ev('block_loop_detected', { reason: 'x' }), 'T', 'a')?.upsert?.kind).toBe('blocked')
  })
  it('carries the block kind on a blocked item', () => {
    expect(deriveFromKanban(ev('blocked', { reason: 'x', kind: 'capability' }), 'T', 'a')?.upsert?.blockKind).toBe('capability')
    expect(deriveFromKanban(ev('blocked', { reason: 'x' }), 'T', 'a')?.upsert?.blockKind).toBe('needs_input')
  })
  it('attaches signal to a blocked item whose reason carries a block', () => {
    const reason = 'I need a key\n```' + SIGNAL_FENCE + '\n{"type":"vault-key","origin":"https://a.com","reason":"x"}\n```'
    const r = deriveFromKanban(ev('blocked', { reason }), 'T', 'a')?.upsert
    expect(r?.kind).toBe('blocked')
    expect(r?.signal?.type).toBe('vault-key')
  })
  it('failed kinds carry payload.error', () => {
    for (const k of ['crashed', 'gave_up', 'timed_out']) {
      expect(deriveFromKanban(ev(k, { error: 'boom' }), 'T', null)?.upsert)
        .toMatchObject({ kind: 'failed', summary: 'boom' })
    }
  })
  it('completed yields done with summary, same key', () => {
    const r = deriveFromKanban(ev('completed', { summary: 'done' }), 'T', 'a')
    expect(r?.upsert).toMatchObject({ key: 'kanban:main:t1', kind: 'done', summary: 'done' })
  })
  it('resolve kinds', () => {
    for (const k of ['claimed', 'unblocked', 'review_reopened', 'archived']) {
      expect(deriveFromKanban(ev(k), 'T', null)).toEqual({ resolveKey: 'kanban:main:t1' })
    }
  })
  it('status resolves unless review/blocked', () => {
    expect(deriveFromKanban(ev('status', { status: 'ready' }), 'T', null)).toEqual({ resolveKey: 'kanban:main:t1' })
    expect(deriveFromKanban(ev('status', { status: 'review' }), 'T', null)).toBeNull()
    expect(deriveFromKanban(ev('status', { status: 'blocked' }), 'T', null)).toBeNull()
  })
  it('other events are null', () => {
    expect(deriveFromKanban(ev('created'), 'T', null)).toBeNull()
    expect(deriveFromKanban(ev('commented'), 'T', null)).toBeNull()
  })
  it('blocked: gates, dependencies and transient errors are not to-dos', () => {
    expect(deriveFromKanban(ev('blocked', { reason: 'initial_status' }), 'T', null)).toBeNull()
    expect(deriveFromKanban(ev('blocked', { reason: 'waits for t_1', kind: 'dependency' }), 'T', null)).toBeNull()
    expect(deriveFromKanban(ev('blocked', { reason: 'no access', kind: 'needs_input' }), 'T', null)?.upsert?.kind).toBe('blocked')
  })
  it('a marked question in triage is told apart, and is not held', () => {
    expect(deriveFromKanban(ev('block_loop_detected', { reason: 'x', nisso_question: true }), 'T', 'a')?.upsert?.question).toBe(true)
    expect(deriveFromKanban(ev('block_loop_detected', { reason: 'x' }), 'T', 'a')?.upsert?.question).toBeUndefined()
  })
  it('only a marked block is held', () => {
    expect(deriveFromKanban(ev('blocked', { reason: 'which one?', kind: null, nisso_question: true }), 'T', 'a')).toMatchObject({ hold: true, upsert: { kind: 'blocked', question: true } })
    for (const e of [
      ev('blocked', { reason: 'x' }),
      ev('blocked', { reason: 'x', nisso_question: 'true' }),
      ev('block_loop_detected', { reason: 'x', nisso_question: true })
    ]) {
      const d = deriveFromKanban(e, 'T', 'a')
      expect(d?.upsert?.kind).toBe('blocked')
      expect(d?.hold).toBeUndefined()
    }
  })
})
