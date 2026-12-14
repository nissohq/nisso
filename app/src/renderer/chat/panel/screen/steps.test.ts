import { describe, expect, it } from 'vitest'
import type { ServerRequest } from '../../../../shared/chat'
import type { ChatMessage, ToolPart } from '../../model'
import { actionNoun, approvalTitle, computerApprovals, describeStep, lastShot, plannedSteps, screenSteps, stepNote } from './steps'

const tool = (id: string, args: Record<string, unknown>, extra: Partial<ToolPart> = {}): ToolPart => ({
  type: 'tool-call', toolCallId: id, toolName: 'computer_use', args, argsText: JSON.stringify(args), ...extra
})
const msg = (parts: ChatMessage['parts'], status: ChatMessage['status'] = 'complete', createdAt = 1_000): ChatMessage => ({ id: `m${createdAt}`, role: 'assistant', parts, status, createdAt })

describe('screenSteps', () => {
  it('keeps only computer_use calls, in order, with their state', () => {
    const steps = screenSteps([
      msg([{ type: 'text', text: 'I look at it.' }, { type: 'tool-call', toolCallId: 'x', toolName: 'terminal', args: {}, argsText: '{}', result: 'ok' }, tool('a', { action: 'focus_app', app: 'Preview' }, { result: '{"ok":true}' })]),
      msg([tool('b', { action: 'type', text: 'Width 1080' })], 'pending', 2_000)
    ])
    expect(steps.map((s) => [s.toolCallId, s.state, s.summary])).toEqual([
      ['a', 'done', 'Opened: Preview'],
      ['b', 'running', 'Typing: Width 1080']
    ])
    expect(steps[0].at).toBe(1_000)
    expect(steps[0].approval).toBe('granted')
  })
  it('marks errors and calls that never got a result in a finished message', () => {
    const steps = screenSteps([msg([tool('a', { action: 'click', element: 3 }, { result: '{"error":"human_has_control"}' }), tool('b', { action: 'key', keys: 'cmd+s' })])])
    expect(steps.map((s) => s.state)).toEqual(['error', 'error'])
  })
  it('reads the screenshot from the stream field or the result, also from capped text', () => {
    const steps = screenSteps([
      msg([tool('a', { action: 'capture' }, { imagePath: '/img/a.png', result: '{}' }), tool('b', { action: 'capture' }, { result: { screenshot_path: '/img/b.png' } }), tool('c', { action: 'capture' }, { result: '{"image_path": "/img/c.png", "tree": "…[truncated' })])
    ])
    expect(steps.map((s) => s.imagePath)).toEqual(['/img/a.png', '/img/b.png', '/img/c.png'])
    expect(lastShot(steps)?.toolCallId).toBe('c')
    expect(lastShot([])).toBeNull()
  })
  it('read-only actions carry no approval and read "only looked"', () => {
    const [s] = screenSteps([msg([tool('a', { action: 'capture' }, { result: '{}' })])])
    expect(s.approval).toBeUndefined()
    expect(stepNote(s)).toBe('only looked')
  })
  it('the last running step waits while an approval is open', () => {
    const steps = screenSteps([msg([tool('a', { action: 'click', element: 7 }, { result: '{}' }), tool('b', { action: 'click', element: 9 })], 'pending')], { waiting: true })
    expect(steps.map((s) => s.state)).toEqual(['done', 'waiting'])
    expect(steps[1].summary).toBe('Click: element #9')
    expect(stepNote(steps[1])).toBe('needs you')
  })
  it('notes follow the answers given in the tab', () => {
    const [s] = screenSteps([msg([tool('a', { action: 'click', element: 1 }, { result: '{}' })])])
    expect(stepNote(s)).toBe('approved')
    expect(stepNote(s, 'always')).toBe('always allowed')
    expect(stepNote(s, 'session')).toBe('for this conversation')
  })
})

describe('step text', () => {
  it('has a done, running, waiting and approval form', () => {
    const a = { text: 'Width 1080' }
    expect(describeStep('type', a, 'done')).toBe('Typed: Width 1080')
    expect(describeStep('type', a, 'now')).toBe('Typing: Width 1080')
    expect(describeStep('type', a, 'noun')).toBe('Typing: Width 1080')
    expect(approvalTitle('click', { coordinate: [340, 220] })).toBe('The bot would click: (340, 220)')
    expect(approvalTitle('scroll', { direction: 'down' })).toBe('The bot would scroll: down')
  })
  it('clips long text and names every approvable action', () => {
    expect(describeStep('type', { text: 'x'.repeat(80) }, 'done').length).toBeLessThan(60)
    for (const a of ['click', 'double_click', 'right_click', 'middle_click', 'drag', 'scroll', 'type', 'key', 'set_value', 'focus_app']) expect(actionNoun(a)).toMatch(/^[a-z][a-z ]+$/)
  })
})

describe('computerApprovals', () => {
  const cu: ServerRequest = { id: 'r1', method: 'approval', params: { command: 'computer_use: click element #5 [FOREGROUND — briefly raises the window / changes focus]', description: 'Allow computer_use to perform `click`?', choices: ['once', 'always', 'deny'] } }
  const term: ServerRequest = { id: 'r2', method: 'approval', params: { command: 'rm -rf x', description: 'Delete' } }
  it('picks the computer_use approvals and reads the action and the mode', () => {
    const r = computerApprovals([term, cu, { id: 'r3', method: 'clarify', params: {} }])
    expect(r).toHaveLength(1)
    expect(r[0]).toMatchObject({ action: 'click', foreground: true })
    expect(r[0].request.id).toBe('r1')
    expect(computerApprovals([{ ...cu, params: { ...cu.params, asked: [] } }])).toEqual([])
  })
})

describe('plannedSteps', () => {
  const todo = (todos: unknown, result?: unknown): ChatMessage => msg([{ type: 'tool-call', toolCallId: 't', toolName: 'todo', args: { todos }, argsText: '', result }])
  it('lists the pending items of the newest todo list', () => {
    expect(plannedSteps([todo([{ id: '1', content: 'Old', status: 'pending' }]), todo([{ id: '1', content: 'Save as', status: 'pending' }, { id: '2', content: 'Done', status: 'completed' }])])).toEqual(['Save as'])
  })
  it('prefers the full list in the result and is empty without a plan', () => {
    expect(plannedSteps([todo([{ id: '1', content: 'only the change', status: 'pending' }], '{"todos":[{"id":"1","content":"A","status":"pending"},{"id":"2","content":"B","status":"pending"}]}')])).toEqual(['A', 'B'])
    expect(plannedSteps([msg([{ type: 'text', text: 'hello' }])])).toEqual([])
  })
})
