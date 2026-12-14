import { render, screen, waitFor } from '@testing-library/react'
import { ChatView } from './ChatView'
import { mockChatApi } from './testApi'

// A part renderer that crashes on a given text: the chat area shows the fallback instead of a blank window.
vi.mock('./parts/TextPart', () => {
  const TextPart = ({ text }: { text: string }) => {
    if (text.includes('BUMM')) throw new Error('bumm')
    return <p>{text}</p>
  }
  return { TextPart, AssistantTextPart: TextPart }
})

test('a render crash inside the chat shows the fallback with Reload', async () => {
  const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
  const m = mockChatApi({
    rows: [{ id: 1, role: 'user', content: 'BUMM', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_000 }]
  })
  render(<ChatView storedId="s1" profile="default" />)
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalled())
  expect(await screen.findByText('Something went wrong while displaying this.')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument()
  spy.mockRestore()
})

test('array content from the server renders text plus an inline image instead of crashing', async () => {
  mockChatApi({
    rows: [
      {
        id: 1, role: 'user', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_000,
        content: [{ type: 'text', text: 'Look at this' }, { type: 'image_url', image_url: { url: 'data:x' } }] as any
      }
    ]
  })
  render(<ChatView storedId="s1" profile="default" />)
  expect(await screen.findByText('Look at this')).toBeInTheDocument()
  expect(await screen.findByRole('img')).toHaveAttribute('src', 'data:x')
})
