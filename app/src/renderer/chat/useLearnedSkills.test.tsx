import { act, renderHook, waitFor } from '@testing-library/react'
import type { SessionSkill } from '../../shared/chat'
import type { ChatMessage } from './model'
import { mockChatApi } from './testApi'
import { skillsByMessage, useLearnedSkills } from './useLearnedSkills'

const skill = (name: string, at = 100): SessionSkill => ({ name, created: false, at })

describe('useLearnedSkills', () => {
  it('loads on open and again on the review event of this conversation only', async () => {
    const m = mockChatApi()
    m.api.chatLearnedSkills.mockResolvedValue([skill('a')])
    const { result } = renderHook(() => useLearnedSkills('s1', 'nim'))
    await waitFor(() => expect(result.current).toEqual([skill('a')]))
    expect(m.api.chatLearnedSkills).toHaveBeenCalledWith('s1', 'nim')
    m.emit('review.summary', { text: 'x' }, 'other')
    m.emit('message.start')
    expect(m.api.chatLearnedSkills).toHaveBeenCalledTimes(1)
    m.api.chatLearnedSkills.mockResolvedValue([skill('a'), skill('b')])
    m.emit('review.summary', { text: 'x' })
    await waitFor(() => expect(result.current).toHaveLength(2))
  })
  it('a failed read gives nothing; a new conversation asks for nothing', async () => {
    const m = mockChatApi()
    m.api.chatLearnedSkills.mockRejectedValue(new Error('x'))
    const { result } = renderHook(() => useLearnedSkills('s1', 'default'))
    await act(async () => {})
    expect(result.current).toEqual([])
    m.api.chatLearnedSkills.mockClear()
    renderHook(() => useLearnedSkills(null, 'default'))
    expect(m.api.chatLearnedSkills).not.toHaveBeenCalled()
  })
  it('drops the answer of the conversation left meanwhile', async () => {
    const m = mockChatApi()
    let late!: (v: SessionSkill[]) => void
    m.api.chatLearnedSkills.mockImplementationOnce(() => new Promise<SessionSkill[]>((r) => (late = r)))
    const { result, rerender } = renderHook(({ id }) => useLearnedSkills(id, 'default'), { initialProps: { id: 's1' } })
    await waitFor(() => expect(m.api.chatLearnedSkills).toHaveBeenCalledTimes(1))
    rerender({ id: 's2' })
    await act(async () => late([skill('a')]))
    expect(result.current).toEqual([])
  })
})

describe('skillsByMessage', () => {
  const msg = (id: string, createdAt: number, o: Partial<ChatMessage> = {}): ChatMessage => ({ id, role: 'assistant', parts: [], status: 'complete', createdAt, ...o })
  it('puts a skill under the last finished reply that started before it', () => {
    const msgs = [msg('a', 10), msg('u', 20, { role: 'user' }), msg('b', 30), msg('c', 40, { status: 'pending' })]
    expect(skillsByMessage(msgs, [skill('x', 25), skill('y', 99), skill('z', 5)])).toEqual({ a: [skill('x', 25)], b: [skill('y', 99)] })
  })
})
