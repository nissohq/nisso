import { render, screen } from '@testing-library/react'
import { mockChatApi } from '../chat/testApi'
import { Conversation } from './Conversation'

vi.mock('../chat/ChatView', async () => {
  const { useEffect } = await import('react')
  return {
    ChatView: ({ storedId, onTitle, onStarted }: { storedId: string | null; onTitle: (t: string) => void; onStarted: () => void }) => {
      useEffect(() => {
        if (!storedId) return
        onTitle(`Title ${storedId}`)
        onStarted()
      })
      return null
    }
  }
})

it('a new conversation opened over another one starts clean', async () => {
  mockChatApi()
  const props = { profile: 'default', resumeKey: 0, backLabel: 'Back', onBack: vi.fn(), onCreated: vi.fn(), onPickBot: vi.fn() }
  const { rerender } = render(<Conversation {...props} session="s1" />)
  expect(await screen.findByText('Title s1')).toBeInTheDocument()
  rerender(<Conversation {...props} session={undefined} />)
  expect(await screen.findByText('New conversation')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: /Who gets the task/ })).toBeInTheDocument()
})
