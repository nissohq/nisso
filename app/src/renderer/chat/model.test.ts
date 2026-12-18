// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { ChatEvent, StoredRow } from '../../shared/chat'
import { MAX_RESULT_CHARS, addQueuedMessage, addSteerMessage, addUserMessage, attachmentName, splitUserText, applyEvent, joinPages, resumeTurn, rowsToMessages, toThreadMessageLike, type ChatMessage } from './model'
import { withAnswerNote, withQuestionSeed } from '../../shared/question-note'
import { questionText } from '../../shared/question-note.fixture'
import { MEDIA_NOTE, stripMediaNote } from '../../shared/media'

let rid = 0
const row = (o: Partial<StoredRow>): StoredRow => ({
  id: ++rid, role: 'assistant', content: null, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1700000000, ...o
})
const call = (id: string, name: string, args: object) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const ev = (type: string, payload: any = {}): ChatEvent => ({ storedId: 's1', type, payload })
const run = (msgs: ChatMessage[], ...evs: ChatEvent[]) => evs.reduce(applyEvent, msgs)
const fresh = () => addUserMessage([], 'hello')

describe('message image parts', () => {
  it('parses image part with image_path from message content', () => {
    const m = rowsToMessages([row({ content: [{ type: 'text', text: 'look' }, { type: 'image', image_path: '/tmp/a.png' }] as any })])
    expect(m[0].parts).toEqual([{ type: 'text', text: 'look' }, { type: 'image', path: '/tmp/a.png' }])
  })
  it('parses image_url data uri as url', () => {
    const m = rowsToMessages([row({ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,YQ==' } }] as any })])
    expect(m[0].parts).toEqual([{ type: 'image', url: 'data:image/png;base64,YQ==' }])
  })
  it('http image_url is kept as url (not a path)', () => {
    const m = rowsToMessages([row({ content: [{ type: 'image_url', image_url: { url: 'https://x.test/a.png' } }] as any })])
    expect(m[0].parts).toEqual([{ type: 'image', url: 'https://x.test/a.png' }])
  })
  it('message.complete content array yields text and image parts', () => {
    const msgs = run(fresh(), ev('message.complete', { text: [{ type: 'text', text: 'done' }, { type: 'image', path: '/b.png' }] }))
    const a = msgs[msgs.length - 1]
    expect(a.parts).toEqual([{ type: 'text', text: 'done' }, { type: 'image', path: '/b.png' }])
    const t: any = toThreadMessageLike(a)
    expect(t.content[1]).toEqual({ type: 'image', image: 'nisso-path:/b.png' })
  })
})

describe('rowsToMessages', () => {
  it('assistant row yields reasoning, text, tool-call parts in order', () => {
    const m = rowsToMessages([
      row({ id: 10, role: 'assistant', content: 'done', reasoning: 'thinking', tool_calls: [call('c1', 'read_file', { path: '/a' })] })
    ])
    expect(m).toHaveLength(1)
    expect(m[0].id).toBe('row:10')
    expect(m[0].status).toBe('complete')
    expect(m[0].parts.map((p) => p.type)).toEqual(['reasoning', 'text', 'tool-call'])
    const t: any = m[0].parts[2]
    expect(t).toMatchObject({ toolCallId: 'c1', toolName: 'read_file', args: { path: '/a' } })
    expect(t.argsText).toBe('{"path":"/a"}')
  })

  it('tool row result attaches to matching call searching backwards', () => {
    const m = rowsToMessages([
      row({ role: 'assistant', content: 'x', tool_calls: [call('c1', 'a', {}), call('c2', 'b', {})] }),
      row({ role: 'tool', tool_call_id: 'c2', tool_name: 'b', content: 'R2' }),
      row({ role: 'tool', tool_call_id: 'c1', tool_name: 'a', content: 'R1' })
    ])
    const parts: any[] = m[0].parts.filter((p) => p.type === 'tool-call')
    expect(parts.find((p) => p.toolCallId === 'c1').result).toBe('R1')
    expect(parts.find((p) => p.toolCallId === 'c2').result).toBe('R2')
  })

  it('orphan tool row becomes a standalone tool-call part', () => {
    const m = rowsToMessages([row({ role: 'tool', tool_call_id: 'zz', tool_name: 'w', content: 'out' })])
    expect(m[0].parts[0]).toMatchObject({ type: 'tool-call', toolCallId: 'zz', toolName: 'w', result: 'out' })
  })

  it('tool-only assistant merges into next assistant text row', () => {
    const m = rowsToMessages([
      row({ id: 1, role: 'user', content: 'question' }),
      row({ id: 2, role: 'assistant', tool_calls: [call('c1', 'a', {})], reasoning: 'r' }),
      row({ id: 3, role: 'tool', tool_call_id: 'c1', tool_name: 'a', content: 'ok' }),
      row({ id: 4, role: 'assistant', content: 'answer' })
    ])
    expect(m.map((x) => x.role)).toEqual(['user', 'assistant'])
    expect(m[1].parts.map((p) => p.type)).toEqual(['reasoning', 'tool-call', 'text'])
    expect((m[1].parts[1] as any).result).toBe('ok')
  })

  it('hidden rows are skipped', () => {
    const m = rowsToMessages([row({ role: 'user', content: 'x', display_kind: 'hidden' }), row({ role: 'user', content: 'y', display_content: 'Y' })])
    expect(m).toHaveLength(1)
    expect(m[0].parts).toEqual([{ type: 'text', text: 'Y' }])
  })

  it('tool result over 20000 chars is truncated with marker', () => {
    const big = 'x'.repeat(MAX_RESULT_CHARS + 5)
    const m = rowsToMessages([row({ role: 'assistant', content: 'a', tool_calls: [call('c', 't', {})] }), row({ role: 'tool', tool_call_id: 'c', content: big })])
    const r = (m[0].parts[1] as any).result as string
    expect(r.startsWith('x'.repeat(MAX_RESULT_CHARS))).toBe(true)
    expect(r.endsWith(`…\n[truncated, ${MAX_RESULT_CHARS + 5} characters]`)).toBe(true)
  })
})

describe('non-string content', () => {
  it('rowsToMessages turns array content into text: text parts joined, images become image parts (unusable ones [image]), stray objects empty, numbers as text', () => {
    const m = rowsToMessages([
      row({ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:x' } }, { type: 'text', text: 'at this' }] as any }),
      row({ role: 'assistant', content: [{ type: 'text', text: 'I see' }] as any }),
      row({ role: 'assistant', content: { weird: true } as any, tool_calls: [call('c1', 'x', {})] }),
      row({ role: 'user', content: 'raw', display_content: [{ type: 'text', text: 'shown' }, { type: 'input_image' }] as any }),
      row({ role: 'system', content: 42 as any })
    ])
    expect(m.map((x) => x.parts.map((p) => (p.type === 'tool-call' ? `tool:${p.toolCallId}` : p.type === 'image' ? undefined : p.text)))).toEqual([
      ['look\nat this', undefined],
      ['I see'],
      ['tool:c1'],
      ['shown\n[image]'],
      ['42']
    ])
  })

  it('live events coerce non-string text the same way', () => {
    const m = run(
      fresh(),
      ev('message.delta', { text: [{ type: 'text', text: 'a' }] }),
      ev('message.interim', { text: [{ type: 'text', text: 'a' }], already_streamed: true, segment: 1 }),
      ev('message.delta', { text: { x: 1 } }),
      ev('message.complete', { text: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }], status: 'complete' })
    )
    expect(m[1].parts.every((p) => p.type !== 'text' || typeof p.text === 'string')).toBe(true)
    expect(m[1].parts.map((p) => (p as any).text)).toEqual(['a\nb'])
  })
})

describe('applyEvent', () => {
  it('delta extends trailing text; after tool opens new text part', () => {
    const m = run(fresh(), ev('message.delta', { text: 'Hel' }), ev('message.delta', { text: 'lo' }),
      ev('tool.start', { tool_id: 't1', name: 'x', args: {} }), ev('message.delta', { text: 'after' }))
    const parts = m[1].parts
    expect(parts.map((p) => p.type)).toEqual(['text', 'tool-call', 'text'])
    expect((parts[0] as any).text).toBe('Hello')
    expect((parts[2] as any).text).toBe('after')
  })

  it('duplicate delta offsets are ignored', () => {
    const m = run(fresh(), ev('message.delta', { text: 'abc', segment: 0, offset: 0 }),
      ev('message.delta', { text: 'abc', segment: 0, offset: 0 }), ev('message.delta', { text: 'def', segment: 0, offset: 3 }))
    expect((m[1].parts[0] as any).text).toBe('abcdef')
  })

  it('tool.start then tool.complete upserts one part by tool_id with result', () => {
    const m = run(fresh(), ev('tool.start', { tool_id: 't1', name: 'read', args: { a: 1 }, context: 'ctx' }),
      ev('tool.complete', { tool_id: 't1', name: 'read', result: 'RES', summary: 'sum', duration_s: 0.4, image_path: '/i.png' }))
    const tools = m[1].parts.filter((p) => p.type === 'tool-call') as any[]
    expect(tools).toHaveLength(1)
    expect(tools[0]).toMatchObject({ toolCallId: 't1', toolName: 'read', args: { a: 1 }, result: 'RES', summary: 'sum', durationS: 0.4, imagePath: '/i.png' })
  })

  it('tool.complete errors: is_error flag or error key', () => {
    const m = run(fresh(), ev('tool.complete', { tool_id: 'a', name: 'n', result: 'x', is_error: true }), ev('tool.complete', { tool_id: 'b', name: 'n', result: { error: 'boom' } }))
    const t = m[1].parts as any[]
    expect(t[0].isError).toBe(true)
    expect(t[1].isError).toBe(true)
  })

  it('tool result over 20000 chars is truncated with marker (live, object result)', () => {
    const m = run(fresh(), ev('tool.complete', { tool_id: 'a', name: 'n', result: { v: 'y'.repeat(MAX_RESULT_CHARS) } }))
    const r = (m[1].parts[0] as any).result as string
    expect(typeof r).toBe('string')
    expect(r).toMatch(/…\n\[truncated, \d+ characters\]$/)
  })

  it('message.complete sets authoritative text and status complete; interrupted → complete with text kept', () => {
    let m = run(fresh(), ev('message.delta', { text: 'part' }), ev('message.complete', { text: 'final', status: 'complete' }))
    expect(m[1].status).toBe('complete')
    expect((m[1].parts[0] as any).text).toBe('final')
    expect(m[1].id).toMatch(/^local:asst:/)
    m = run(fresh(), ev('message.delta', { text: 'part' }), ev('message.complete', { text: 'part', status: 'interrupted' }))
    expect(m[1].status).toBe('complete')
    expect((m[1].parts[0] as any).text).toBe('part')
  })

  it('message.complete status error → status error', () => {
    const m = run(fresh(), ev('message.complete', { text: 'error', status: 'error' }))
    expect(m[1].status).toBe('error')
  })

  it('cumulative final after a tool does not duplicate earlier text', () => {
    const m = run(fresh(), ev('message.delta', { text: 'A' }), ev('tool.start', { tool_id: 't', name: 'x' }), ev('message.delta', { text: "B'" }), ev('message.complete', { text: 'AB', status: 'complete' }))
    expect(m[1].parts.map((p) => (p.type === 'text' ? p.text : p.type))).toEqual(['A', 'tool-call', 'B'])
  })

  it('whitespace-only or empty final keeps parts', () => {
    const m = run(fresh(), ev('message.delta', { text: 'part' }), ev('message.complete', { text: '  \n', status: 'complete' }))
    expect(m[1].parts).toEqual([{ type: 'text', text: 'part' }])
    expect(m[1].status).toBe('complete')
  })

  it('final differing only by trailing newline leaves parts unchanged', () => {
    const m = run(fresh(), ev('message.delta', { text: 'done' }), ev('message.complete', { text: 'done\n', status: 'complete' }))
    expect(m[1].parts).toEqual([{ type: 'text', text: 'done' }])
  })

  it('multi-segment final: interim + deltas equal to final are kept; final equal to earlier text drops suffix draft', () => {
    let m = run(fresh(), ev('message.interim', { text: 'one ' }), ev('message.delta', { text: 'two' }), ev('message.complete', { text: 'one two', status: 'complete' }))
    expect(m[1].parts.map((p: any) => p.text)).toEqual(['one ', 'two'])
    m = run(fresh(), ev('message.delta', { text: 'A' }), ev('tool.start', { tool_id: 't', name: 'x' }), ev('message.delta', { text: 'draft' }), ev('message.complete', { text: 'A', status: 'complete' }))
    expect(m[1].parts.map((p) => p.type)).toEqual(['text', 'tool-call'])
  })

  it('reasoning_details and error key', () => {
    const m = rowsToMessages([row({ content: 'a', reasoning_details: [{ type: 'x', text: 'think' }] as any })])
    expect((m[0].parts[0] as any)).toEqual({ type: 'reasoning', text: 'think' })
    const l = run(fresh(), ev('tool.complete', { tool_id: 'a', name: 'n', result: { error: null, ok: 1 } }))
    expect((l[1].parts[0] as any).isError).toBeUndefined()
  })

  it('interim seals the text part', () => {
    const m = run(fresh(), ev('message.interim', { text: 'meanwhile' }), ev('message.delta', { text: 'new' }))
    expect(m[1].parts.map((p) => (p as any).text)).toEqual(['meanwhile', 'new'])
  })

  it('interim already_streamed replaces the streamed commentary instead of duplicating it', () => {
    const m = run(
      fresh(),
      ev('message.delta', { text: 'Meanwhile' }),
      ev('message.delta', { text: 'I check' }),
      ev('message.interim', { text: 'Meanwhile I check.', already_streamed: true, turn_id: 't1', segment: 1 }),
      ev('tool.start', { tool_id: 'g', name: 'grep' }),
      ev('message.delta', { text: 'Done.' })
    )
    expect(m[1].parts.map((p) => (p.type === 'tool-call' ? `tool:${p.toolCallId}` : (p as any).text))).toEqual(['Meanwhile I check.', 'tool:g', 'Done.'])
  })

  it('interim equal to the trailing unsealed text (whitespace-normalised) replaces it even without already_streamed', () => {
    const m = run(fresh(), ev('message.delta', { text: 'one  two\n' }), ev('message.interim', { text: 'one two' }), ev('message.delta', { text: 'three' }))
    expect(m[1].parts.map((p) => (p as any).text)).toEqual(['one two', 'three'])
  })

  it('interim that differs from the trailing text is appended and sealed', () => {
    const m = run(fresh(), ev('message.delta', { text: 'before' }), ev('message.interim', { text: 'other text' }), ev('message.delta', { text: 'after' }))
    expect(m[1].parts.map((p) => (p as any).text)).toEqual(['before', 'other text', 'after'])
  })

  it('a re-sent interim for an already sealed segment is dropped', () => {
    const m = run(
      fresh(),
      ev('message.delta', { text: 'commentary' }),
      ev('message.interim', { text: 'commentary', already_streamed: true, segment: 1 }),
      ev('tool.start', { tool_id: 'g', name: 'grep' }),
      ev('message.interim', { text: 'commentary', already_streamed: true, segment: 1 })
    )
    expect(m[1].parts.map((p) => p.type)).toEqual(['text', 'tool-call'])
    const once = run(fresh(), ev('message.delta', { text: 'x' }), ev('message.interim', { text: 'x', already_streamed: true, segment: 2 }))
    expect(run(once, ev('message.interim', { text: 'x', already_streamed: true, segment: 2 }))).toBe(once)
  })

  it('interim + final: tool turn with commentary renders each text once, in order', () => {
    const m = run(
      fresh(),
      ev('message.delta', { text: 'All right. ' }),
      ev('tool.start', { tool_id: 'a', name: 'read_file' }),
      ev('tool.complete', { tool_id: 'a', name: 'read_file', result: 'ok' }),
      ev('message.delta', { text: 'I look at it meanwhile.' }),
      ev('message.interim', { text: 'I look at it meanwhile.', already_streamed: true, segment: 1 }),
      ev('tool.start', { tool_id: 'b', name: 'grep' }),
      ev('tool.complete', { tool_id: 'b', name: 'grep', result: 'ok' }),
      ev('message.delta', { text: 'The end.' }),
      ev('message.complete', { text: 'All right. I look at it meanwhile.The end.', status: 'complete' })
    )
    expect(m[1].parts.map((p) => (p.type === 'tool-call' ? `tool:${p.toolCallId}` : (p as any).text))).toEqual(['All right. ', 'tool:a', 'I look at it meanwhile.', 'tool:b', 'The end.'])
  })

  it('reasoning deltas go into one reasoning part before text', () => {
    const m = run(fresh(), ev('message.delta', { text: 'a' }), ev('reasoning.delta', { text: 'g1' }), ev('reasoning.delta', { text: 'g2' }), ev('reasoning.available', { text: 'g1g2' }))
    expect(m[1].parts.map((p) => p.type)).toEqual(['reasoning', 'text'])
    expect((m[1].parts[0] as any).text).toBe('g1g2')
  })

  it('delta without pending assistant creates one; unknown events return same array', () => {
    const m = run([], ev('message.delta', { text: 'x' }))
    expect(m[0]).toMatchObject({ role: 'assistant', status: 'pending' })
    expect(applyEvent(m, ev('resync'))).toBe(m)
    expect(applyEvent(m, ev('readonly'))).toBe(m)
    expect(applyEvent(m, ev('session.title', { title: 't' }))).toBe(m)
  })

  it('does not mutate input and ignores empty deltas', () => {
    const base = fresh()
    const snap = JSON.stringify(base)
    const next = applyEvent(base, ev('message.delta', { text: 'q' }))
    expect(JSON.stringify(base)).toBe(snap)
    expect(next).not.toBe(base)
    expect(applyEvent(next, ev('message.delta', { text: '' }))).toBe(next)
  })
})

describe('addUserMessage / toThreadMessageLike', () => {
  it('adds user + pending assistant without mutating', () => {
    const base: ChatMessage[] = []
    const m = addUserMessage(base, 'hi')
    expect(base).toHaveLength(0)
    expect(m.map((x) => x.role)).toEqual(['user', 'assistant'])
    expect(m[0].id).toMatch(/^local:user:/)
    expect(m[1].status).toBe('pending')
    expect(m[1].parts).toEqual([])
  })

  it('toThreadMessageLike maps pending → running', () => {
    const m = fresh()
    expect((toThreadMessageLike(m[1]) as any).status).toEqual({ type: 'running' })
    expect((toThreadMessageLike({ ...m[1], status: 'error' }) as any).status).toEqual({ type: 'incomplete', reason: 'error' })
    expect((toThreadMessageLike({ ...m[1], status: 'complete' }) as any).status).toEqual({ type: 'complete', reason: 'stop' })
    const u: any = toThreadMessageLike(m[0])
    expect(u.role).toBe('user')
    expect(u.content).toEqual([{ type: 'text', text: 'hello' }])
  })
})

describe('applyEvent identity', () => {
  it('a delta copies only the pending message; earlier messages keep their identity', () => {
    const done = run(fresh(), ev('message.delta', { text: 'first' }), ev('message.complete', { text: 'first' }))
    const next = addUserMessage(done, 'more')
    const streamed = run(next, ev('message.delta', { text: 'sec' }))
    const again = applyEvent(streamed, ev('message.delta', { text: 'ond' }))
    expect(again).not.toBe(streamed)
    for (let i = 0; i < again.length - 1; i++) expect(again[i]).toBe(streamed[i])
    expect(again[again.length - 1]).not.toBe(streamed[streamed.length - 1])
    expect(applyEvent(again, ev('tool.progress', {}))).toBe(again)
  })
})

describe('steer (message sent while the turn runs)', () => {
  const texts = (msgs: ChatMessage[]) => msgs.map((m) => `${m.role}:${m.status}:${m.parts.map((p) => (p.type === 'text' ? p.text : p.type)).join('|')}`)

  it('keeps streaming above the steer until a tool batch finishes, then answers below it', () => {
    let m = run(fresh(), ev('message.start'), ev('message.delta', { text: 'Looking…' }), ev('tool.start', { tool_id: 't1', name: 'read_file' }))
    m = addSteerMessage(m, 'rather briefly')
    expect(m[m.length - 1].steer).toBe('waiting')
    m = run(m, ev('tool.complete', { tool_id: 't1', result: 'ok' }))
    expect(m.map((x) => x.steer ?? null)).toEqual([null, null, 'ready'])
    m = run(m, ev('message.delta', { text: 'In short: done.' }), ev('message.complete', { text: 'In short: done.', status: 'complete' }))
    expect(texts(m)).toEqual([
      'user:complete:hello',
      'assistant:complete:Looking…|tool-call',
      'user:complete:rather briefly',
      'assistant:complete:In short: done.'
    ])
    expect(m.some((x) => x.steer)).toBe(false)
  })

  it('a tool result lands in the card above the steer even after the split', () => {
    let m = run(fresh(), ev('tool.start', { tool_id: 'a', name: 'x' }), ev('tool.start', { tool_id: 'b', name: 'y' }))
    m = addSteerMessage(m, 'stop')
    m = run(m, ev('tool.complete', { tool_id: 'a', result: 1 }), ev('tool.complete', { tool_id: 'b', result: 2 }), ev('message.delta', { text: 'ok' }))
    const tools = m[1].parts.filter((p: any) => p.type === 'tool-call') as any[]
    expect(tools.map((t) => t.result)).toEqual([1, 2])
    expect(texts(m).slice(2)).toEqual(['user:complete:stop', 'assistant:pending:ok'])
  })

  it('a steer not taken before the turn ends stays a plain user message; the next turn goes below it', () => {
    let m = run(fresh(), ev('message.delta', { text: 'Reply' }))
    m = addSteerMessage(m, 'something more')
    m = run(m, ev('message.complete', { text: 'Reply', status: 'complete' }))
    expect(texts(m)).toEqual(['user:complete:hello', 'assistant:complete:Reply', 'user:complete:something more'])
    expect(m[2].steer).toBeUndefined()
    m = run(m, ev('message.start'), ev('message.delta', { text: 'OK' }))
    expect(texts(m)[3]).toBe('assistant:pending:OK')
  })

  it('without a running turn it is a normal prompt', () => {
    const m = addSteerMessage([], 'hello')
    expect(texts(m)).toEqual(['user:complete:hello', 'assistant:pending:'])
  })
})

describe('addQueuedMessage (a message that gets its own turn)', () => {
  it('stays below the running reply, also after a tool batch; the next turn answers it', () => {
    let m = run(fresh(), ev('message.start'), ev('message.delta', { text: 'one' }))
    m = addQueuedMessage(m, 'later', ['/h/a.txt'])
    m = run(m, ev('tool.start', { tool_id: 't', name: 'terminal' }), ev('tool.complete', { tool_id: 't', name: 'terminal', result: 'ok' }), ev('message.delta', { text: 'two' }))
    expect(m.map((x) => x.role)).toEqual(['user', 'assistant', 'user'])
    expect(m[2]).toMatchObject({ steer: 'queued', files: ['/h/a.txt'] })
    m = run(m, ev('message.complete', { text: 'two', status: 'complete' }))
    expect(m[2].steer).toBeUndefined()
    m = run(m, ev('message.start'), ev('message.delta', { text: 'answer' }))
    expect(m.map((x) => x.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
  })
  it('with no turn running it is an ordinary message', () => {
    expect(addQueuedMessage([], 'hello').map((x) => [x.role, x.status, x.steer])).toEqual(addUserMessage([], 'hello').map((x) => [x.role, x.status, x.steer]))
  })
})

it('a conversation started from a question shows the words and files of the owner', () => {
  const sent = withQuestionSeed('Why?', 'Task: t_1', 'Anna')
  const [m] = rowsToMessages([row({ role: 'user', content: `${sent}\n\n${MEDIA_NOTE}\n@file:\`/h/a.txt\`` })])
  expect(m.parts).toEqual([{ type: 'text', text: 'Why?' }])
  expect(m.files).toEqual(['/h/a.txt'])
})

describe('user message attachments', () => {
  const stored = 'are you sure you did it like that?\n@file:/h/.hermes/attachments/e117a6b84787-Naval-map.md\n@file:"/h/a b/c.txt"\n\n--- Attached Context ---\n\n📄 @file:/h/x.md (4725 tokens)\n```markdown\n# NAVAL\n```'
  describe('splitUserText on runs of spaces and lines', () => {
    /** As it was: the same matches, but slow. */
    const old = (raw: string): { text: string; files: string[] } => {
      const files: string[] = []
      const text = stripMediaNote(raw)
        .replace(/\n*--- (?:Context Warnings|Attached Context) ---\n[\s\S]*$/, '')
        .replace(/(^|\s)@file:(?:`([^`]+)`|"([^"]+)"|'([^']+)'|(\S+))/g, (_m, lead: string, a?: string, b?: string, c?: string, d?: string) => {
          const path = a ?? b ?? c ?? d ?? ''
          if (path && !files.includes(path)) files.push(path)
          return lead
        })
        .replace(/[ \t]+\n/g, '\n')
        .trim()
      return { text, files }
    }
    const A = '--- Attached Context ---\n'
    const W = '--- Context Warnings ---\n'

    it.each([
      'sima', 'one\ntwo', 'one  \n	\ntwo 	\n', `x\n\n${A}y`, `${A}y`, `x ${A}y`, `x${A}y`, `x\n\n---\n\n${W}y\n${A}z`, `x\r\n \r\n${A}`, `\n\n\n${A}`, `x\n \n ${A}y`, `x\n--- Attached Context ---`,
      `@file:a.txt  \n@file:"b c"\n\n${A}`, '  \n  \n', ' \u00a0\n\u2003\n', `x\n\n${MEDIA_NOTE}`, ''
    ])('as before: %j', (s) => expect(splitUserText(s)).toEqual(old(s)))

    it('as before, whatever they are', () => {
      const bits = ['\n', '\n\n', ' ', '\t', '\r', 'a', '-', '---', '--- ', A, W, '--- Attached Context ---', '@file:x', '@file:`y z`', '\u00a0']
      let seed = 7
      const any = () => bits[(seed = (seed * 48271) % 2147483647) % bits.length]
      for (let i = 0; i < 5000; i++) {
        const s = Array.from({ length: 1 + (i % 14) }, any).join('')
        expect(splitUserText(s), JSON.stringify(s)).toEqual(old(s))
      }
    })

    it('are fast', () => {
      const began = performance.now()
      for (const s of ['\n'.repeat(40_000) + 'x', 'a' + ' '.repeat(40_000) + 'b', 'a' + ' \t'.repeat(20_000) + 'b', 'a' + '\n'.repeat(40_000) + '--- Attached' + '\n'.repeat(40_000) + 'b']) splitUserText(s)
      expect(performance.now() - began).toBeLessThan(300)
    })
  })

  it('splitUserText keeps what was typed and lists the attached paths (quoted ones too)', () => {
    expect(splitUserText(stored)).toEqual({ text: 'are you sure you did it like that?', files: ['/h/.hermes/attachments/e117a6b84787-Naval-map.md', '/h/a b/c.txt'] })
    expect(splitUserText('only text')).toEqual({ text: 'only text', files: [] })
  })
  it('a stored user row becomes text + file chips, without the expanded file content', () => {
    const [m] = rowsToMessages([row({ role: 'user', content: 'Look\n@file:/h/att/0123456789ab-notes.md\n\n--- Attached Context ---\n\nCONTENT' })])
    expect(m.parts).toEqual([{ type: 'text', text: 'Look' }])
    expect(m.files).toEqual(['/h/att/0123456789ab-notes.md'])
    expect(toThreadMessageLike(m).metadata).toEqual({ custom: { files: ['/h/att/0123456789ab-notes.md'] } })
    expect(attachmentName(m.files![0])).toBe('notes.md')
  })
  it('addUserMessage carries the files; a files-only message has no empty text part', () => {
    const [u] = addUserMessage([], '', ['/tmp/0123456789ab-a.md'])
    expect(u.parts).toEqual([])
    expect(u.files).toEqual(['/tmp/0123456789ab-a.md'])
  })
})

describe('turn bookkeeping', () => {
  it('message.complete stores end time and non-zero usage', () => {
    const a = run(fresh(), ev('message.complete', { text: 'k', usage: { input: 10000, output: 2400, cost_usd: 0.083 } })).at(-1)!
    expect(a.turn?.endedAt).toBeTypeOf('number')
    expect(a.turn).toMatchObject({ tokens: 12400, costUsd: 0.083 })
    const t: any = toThreadMessageLike(a)
    expect(t.metadata.custom.turn.tokens).toBe(12400)
  })
  it('zero usage is left out', () => {
    const a = run(fresh(), ev('message.complete', { text: 'k', usage: { input: 0, output: 0, cost_usd: 0 } })).at(-1)!
    expect(a.turn).toEqual({ endedAt: expect.any(Number) })
  })
  it('an error closes the turn', () => {
    const a = run(fresh(), ev('error', { message: 'x' })).at(-1)!
    expect(a.status).toBe('error')
    expect(a.turn?.endedAt).toBeTypeOf('number')
  })
})

test('toThreadMessageLike drops whitespace-only text so adjacent tool calls stay one group', () => {
  const m: ChatMessage = {
    id: 'a', role: 'assistant', status: 'complete',
    parts: [
      { type: 'tool-call', toolCallId: 'x', toolName: 'skill_view', args: {}, argsText: '{}' } as any,
      { type: 'text', text: '\n\n' },
      { type: 'tool-call', toolCallId: 'y', toolName: 'web_extract', args: {}, argsText: '{}' } as any,
      { type: 'text', text: 'Done.' }
    ]
  }
  const types = (toThreadMessageLike(m).content as any[]).map((p) => p.type)
  expect(types).toEqual(['tool-call', 'tool-call', 'text'])
})

describe('one turn is one message', () => {
  const user = (content: string) => row({ role: 'user', content })
  const ls = (id: string) => call(id, 'terminal', {})
  const result = (id: string) => row({ role: 'tool', content: 'ok', tool_call_id: id, tool_name: 'terminal' })

  it('commentary + tool rows up to the next user row are one message', () => {
    const rows = [
      user('Question'), row({ content: 'I look at it.', tool_calls: [ls('a')] }), result('a'),
      row({ content: 'One more.', tool_calls: [ls('b')] }), result('b'), row({ content: 'Done.' })
    ]
    const m = rowsToMessages(rows)
    expect(m.map((x) => x.id)).toEqual([`row:${rows[0].id}`, `row:${rows[1].id}`])
    expect(m[1].parts.map((p) => p.type)).toEqual(['text', 'tool-call', 'text', 'tool-call', 'text'])
  })
  it('two finished replies in a row stay two messages', () => {
    expect(rowsToMessages([row({ content: 'One' }), row({ content: 'Two' })])).toHaveLength(2)
  })
  it('joinPages merges a turn cut by the page border and attaches the orphan result', () => {
    const older = rowsToMessages([user('K'), row({ tool_calls: [ls('a')] })])
    const orphan = result('a')
    const newer = rowsToMessages([orphan, row({ content: 'Done.' })])
    const before = JSON.stringify([older, newer])
    const m = joinPages(older, newer)
    expect(m).toHaveLength(2)
    expect(m[1].id).toBe(`row:${orphan.id}`)
    expect(m[1].parts).toMatchObject([{ type: 'tool-call', toolCallId: 'a', result: 'ok' }, { type: 'text', text: 'Done.' }])
    expect(JSON.stringify([older, newer])).toBe(before)
  })
  it('joinPages keeps pages apart when the older one ends with a finished reply', () => {
    expect(joinPages(rowsToMessages([row({ content: 'One' })]), rowsToMessages([row({ content: 'Two' })]))).toHaveLength(2)
  })
  it('resumeTurn continues an open reply, else appends a pending one', () => {
    const open = rowsToMessages([user('K'), row({ tool_calls: [ls('a')] })])
    expect(resumeTurn(open, 'x').map((m) => m.status)).toEqual(['complete', 'pending'])
    expect(open[1].status).toBe('complete')
    const done = rowsToMessages([row({ content: 'One' }), user('K')])
    expect(resumeTurn(done, 'x').at(-1)).toMatchObject({ id: 'x', role: 'assistant', status: 'pending', parts: [] })
  })
  it('reasoning after a tool call stays after it', () => {
    const m = run(
      fresh(), ev('reasoning.delta', { text: 'one' }), ev('tool.start', { tool_id: 'a', name: 'terminal', args: {} }),
      ev('reasoning.delta', { text: 'tw' }), ev('reasoning.delta', { text: 'o' }), ev('message.delta', { text: 'Done.' }),
      ev('reasoning.available', { text: 'two' })
    )
    expect(m[1].parts.map((p) => (p.type === 'reasoning' ? p.text : p.type))).toEqual(['one', 'tool-call', 'two', 'text'])
  })
  it('a late reasoning.available for the thinking before a call adds nothing', () => {
    const m = run(fresh(), ev('reasoning.delta', { text: 'one' }), ev('tool.start', { tool_id: 'a', name: 'terminal', args: {} }), ev('reasoning.available', { text: 'one' }))
    expect(m[1].parts.map((p) => p.type)).toEqual(['reasoning', 'tool-call'])
  })
})

describe('project text in a user message', () => {
  it('is not shown, and a part that held only it disappears', () => {
    const block = '<nisso-project id="p_1" rev="r">\nx\n</nisso-project>'
    const rows = [{
      id: 1, role: 'user', timestamp: 1,
      content: [{ type: 'text', text: 'Look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }, { type: 'text', text: block }]
    }] as any
    const [m] = rowsToMessages(rows)
    expect(m.parts).toEqual([{ type: 'text', text: 'Look' }, { type: 'image', url: 'data:image/png;base64,AA' }])
  })
})

describe("a bot's question about a task", () => {
  const ONE = '@kutato asks about the task “Product text”: In English too?'
  const TWO = '@iro asks about the task “Poster”: Upright?'
  const one = questionText('kutato', 'Product text', 'In English\ntoo?')
  const two = questionText('iro', 'Poster', 'Upright?')
  const shown = (msgs: ChatMessage[]) => msgs.map((m) => [m.role, m.parts.map((p) => (p.type === 'text' ? p.text : p.type)).join('')])

  it('is a quiet line each, and no message of the owner', () => {
    const m = rowsToMessages([row({ role: 'user', content: `${one}\n${two}` }), row({ content: 'OK' })])
    expect(shown(m)).toEqual([['system', ONE], ['system', TWO], ['assistant', 'OK']])
    expect(new Set(m.map((x) => x.id)).size).toBe(3)
  })
  it('what came with it shows as before', () => {
    const done = '✔ [default] @kutato Kanban t_1 done — Copy'
    expect(shown(rowsToMessages([row({ role: 'user', content: `${done}\n${one}\n\nMy words` })]))).toEqual([['system', ONE], ['user', `${done}\n\nMy words`]])
    const files = rowsToMessages([row({ role: 'user', content: `${one}\n\n@file:/a.png` })])
    expect(files.map((x) => [x.role, x.files])).toEqual([['system', undefined], ['user', ['/a.png']]])
    expect(shown(rowsToMessages([row({ role: 'user', content: [{ type: 'text', text: one }, { type: 'image', path: '/a.png' }] as any })]))).toEqual([['system', ONE], ['user', 'image']])
  })
  it('an answer chosen on the card shows as the words alone', () => {
    const sent = withAnswerNote('In short', { question: 'In what style?', askId: 'ask_1' }, 'Anna', 'Respond to Anna in Hungarian.')
    expect(shown(rowsToMessages([row({ role: 'user', content: sent }), row({ role: 'user', content: `${one}\n\n${sent}` })]))).toEqual([['user', 'In short'], ['system', ONE], ['user', 'In short']])
  })
  it('only of a user message', () => {
    expect(shown(rowsToMessages([row({ content: one })]))).toEqual([['assistant', one]])
  })
  it('live: the same lines, above the answer', () => {
    const told = [ev('status.update', { kind: 'process', text: one }), ev('status.update', { kind: 'process', text: two })]
    const turn = [ev('message.start'), ev('message.delta', { text: 'OK' }), ev('message.complete', { text: 'OK' })]
    const live = run([], ...told, ...turn)
    expect(shown(live)).toEqual([['system', ONE], ['system', TWO], ['assistant', 'OK']])
    expect(shown(run([], turn[0], ...told, ...turn.slice(1)))).toEqual(shown(live))
    // Asked again later: another line.
    expect(shown(run(live, told[0]))).toHaveLength(4)
  })
  it('live: once, when the loaded conversation has it already', () => {
    const loaded = resumeTurn(rowsToMessages([row({ role: 'user', content: one })]), 'local:running:1')
    expect(shown(run(loaded, ev('status.update', { text: one })))).toEqual([['system', ONE], ['assistant', '']])
  })
  it('live: any other status shows nothing', () => {
    const m = fresh()
    for (const p of [{ text: '✔ [default] @kutato Kanban t_1 done — x' }, { text: 1 }, undefined]) expect(run(m, ev('status.update', p))).toBe(m)
  })
})
