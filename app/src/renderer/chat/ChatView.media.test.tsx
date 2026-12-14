import { render, screen, waitFor } from '@testing-library/react'
import { mediaUrlOf } from '../../shared/media'
import { ChatView } from './ChatView'
import { mockChatApi } from './testApi'

const row = (id: number, role: string, content: string) => ({
  id, role, content, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_000 + id
})

async function mount(content: string, over: Record<string, unknown> = { mediaUrl: (p: string) => mediaUrlOf(p) }) {
  const m = mockChatApi({ rows: [row(1, 'user', 'Show me'), row(2, 'assistant', content)] })
  Object.assign(m.api, over)
  render(<ChatView storedId="s1" profile="default" />)
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalled())
  return m
}

test('MEDIA: tags become images and a video player under the text, the tags themselves hidden', async () => {
  await mount('Done:\n\nMEDIA:/k/A-feed.png\nMEDIA:/k/promo.mp4')
  const img = await screen.findByRole('img', { name: 'A-feed.png' })
  expect(img).toHaveAttribute('src', 'nisso-media://local/k/A-feed.png')
  const video = screen.getByLabelText('promo.mp4')
  expect(video.tagName).toBe('VIDEO')
  expect(video).toHaveAttribute('src', 'nisso-media://local/k/promo.mp4')
  expect(screen.getByText('Done:')).toBeInTheDocument()
  expect(screen.queryByText(/MEDIA:/)).toBeNull()
})

test('media paths listed in the text keep the list and get previews too', async () => {
  await mount('Feed:\n\n- /k/B-feed.png\n- /k/C-feed.png')
  expect(await screen.findByRole('img', { name: 'B-feed.png' })).toBeInTheDocument()
  expect(screen.getByRole('img', { name: 'C-feed.png' })).toBeInTheDocument()
  expect(screen.getByText('/k/B-feed.png')).toBeInTheDocument()
})

test('without local media urls (the phone) an image comes through the engine and a video is a named chip', async () => {
  const m = await mount('MEDIA:/k/A.png\nMEDIA:/k/v.mp4', { mediaUrl: undefined })
  await waitFor(() => expect(m.api.chatImage).toHaveBeenCalledWith('/k/A.png', 'default'))
  expect(await screen.findByRole('button', { name: 'v.mp4' })).toBeInTheDocument()
  expect(document.querySelector('video')).toBeNull()
})

test('an inline data:image (engine API server) shows as the image', async () => {
  await mount('Here: ![picture](data:image/png;base64,iVBORw0KGgo=)')
  expect(await screen.findByRole('img', { name: 'picture' })).toHaveAttribute('src', 'data:image/png;base64,iVBORw0KGgo=')
})
