import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { mockChatApi } from '../chat/testApi'
import { Conversation } from './Conversation'

vi.mock('../chat/ChatView', async () => {
  const { useEffect } = await import('react')
  return {
    ChatView: ({ storedId, onTitle, onStarted, autoFocus = true, composerLead }: { storedId: string | null; onTitle: (t: string) => void; onStarted: () => void; autoFocus?: boolean; composerLead?: ReactNode }) => {
      useEffect(() => {
        if (!storedId) return
        onTitle(`Title ${storedId}`)
        onStarted()
      })
      return (
        <>
          {composerLead}
          {autoFocus && <p>writes at once</p>}
        </>
      )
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

it('in the iPhone app, where a focus brings up the keyboard, only a new conversation begins with writing', async () => {
  mockChatApi()
  const props = { profile: 'default', resumeKey: 0, backLabel: 'Back', onBack: vi.fn(), onCreated: vi.fn(), onPickBot: vi.fn() }
  const w = window as unknown as { __NISSO_HOST__?: number }
  const { rerender } = render(<Conversation {...props} session="s1" />)
  expect(await screen.findByText('writes at once')).toBeInTheDocument()
  w.__NISSO_HOST__ = 1
  try {
    rerender(<Conversation {...props} session="s2" />)
    expect(await screen.findByText('Title s2')).toBeInTheDocument()
    expect(screen.queryByText('writes at once')).toBeNull()
    rerender(<Conversation {...props} session={undefined} />)
    expect(await screen.findByText('writes at once')).toBeInTheDocument()
  } finally {
    delete w.__NISSO_HOST__
  }
})
