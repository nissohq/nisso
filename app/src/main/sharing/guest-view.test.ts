import { describe, expect, it } from 'vitest'
import { questionText } from '../../shared/question-note.fixture'
import { eventForGuest, rowForGuest } from './guest-view'

describe('rowForGuest', () => {
  it('shows a guest no project text of a user message', () => {
    const block = '<nisso-project id="p_1" rev="r">\nx\n</nisso-project>'
    const row = (content: unknown) => ({ id: 1, role: 'user', content, display_kind: null, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1 }) as never
    expect(rowForGuest(row(`Hi\n\n${block}`)).content).toBe('Hi')
    expect(rowForGuest(row([{ type: 'text', text: 'Look' }, { type: 'image_url', image_url: { url: 'x' } }, { type: 'text', text: block }])).content).toBe('Look')
  })
  it("a bot's question about a task: nothing of it, and no empty message", () => {
    const row = (content: string) => ({ id: 1, role: 'user', content, display_kind: null, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1 }) as never
    const asked = questionText('kutato', 'Copy', 'In English too?')
    expect(rowForGuest(row(asked))).toMatchObject({ id: 1, content: '', display_kind: 'hidden' })
    expect(rowForGuest(row(`${asked}\n\nHi`))).toMatchObject({ content: 'Hi' })
    expect(rowForGuest(row(`${asked}\n\nHi`)).display_kind).toBeUndefined()
    const title = asked.replace(/\n/g, ' ').slice(0, 60)
    expect(eventForGuest({ storedId: 's', type: 'session.title', payload: { title } })?.payload).toEqual({ title: '' })
  })
})
