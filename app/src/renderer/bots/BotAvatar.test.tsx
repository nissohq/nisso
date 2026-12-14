import { act, render, screen, waitFor } from '@testing-library/react'
import type { NissoApi } from '../../shared/ipc'
import { BotAvatar, resetAvatarCache, saveBotAvatar } from './BotAvatar'

const PNG = 'data:image/png;base64,iVBORw0KGgo='

beforeEach(() => resetAvatarCache())

test('initials without an avatar, the image once loaded, one fetch per bot for all views', async () => {
  const botAvatar = vi.fn(async (p: string) => (p === 'nim' ? PNG : null))
  window.nisso = { botAvatar, setBotAvatar: vi.fn(async () => {}) } as unknown as NissoApi
  const { container } = render(
    <>
      <BotAvatar profile="nim" label="Nim" state="working" />
      <BotAvatar profile="nim" label="Nim" />
      <BotAvatar profile="mira-bot" label="mira bot" />
    </>
  )
  await waitFor(() => expect(container.querySelectorAll('img')).toHaveLength(2))
  expect(screen.getByText('MB')).toBeInTheDocument()
  expect(botAvatar).toHaveBeenCalledTimes(2)
  expect(container.querySelector('.bot-avatar-working .dot-working')).not.toBeNull()
})

test('saving updates every view; removing falls back to initials', async () => {
  const setBotAvatar = vi.fn(async () => {})
  window.nisso = { botAvatar: vi.fn(async () => null), setBotAvatar } as unknown as NissoApi
  const { container } = render(<BotAvatar profile="nim" label="Nim" />)
  await screen.findByText('N')
  await act(() => saveBotAvatar('nim', PNG))
  expect(setBotAvatar).toHaveBeenCalledWith('nim', PNG)
  expect(container.querySelector('img')).toHaveAttribute('src', PNG)
  await act(() => saveBotAvatar('nim', null))
  expect(container.querySelector('img')).toBeNull()
  expect(screen.getByText('N')).toBeInTheDocument()
})

test('a failing gateway shows the initials', async () => {
  window.nisso = { botAvatar: vi.fn(async () => { throw new Error('down') }) } as unknown as NissoApi
  render(<BotAvatar profile="nim" label="Nim" />)
  expect(await screen.findByText('N')).toBeInTheDocument()
})
