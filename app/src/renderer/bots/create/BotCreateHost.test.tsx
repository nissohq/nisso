import { act, render, screen } from '@testing-library/react'
import type { NissoApi } from '../../../shared/ipc'
import { CreatedBanner, justCreated } from './CreatedBanner'
import { BotCreateHost } from './BotCreateHost'
import { openBotCreate } from './events'

beforeEach(() => {
  window.nisso = {
    adminProfiles: vi.fn(async () => []),
    adminModelInfo: vi.fn(async () => ({ model: 'm', provider: 'p', effort: 'medium', effectiveContextLength: 0, capabilities: {} })),
    adminModelOptions: vi.fn(async () => ({ model: 'm', provider: 'p', providers: [] })),
    adminMessagingPlatforms: vi.fn(async () => []),
    adminSkills: vi.fn(async () => []),
    adminMcpServers: vi.fn(async () => []),
    adminSoul: vi.fn(async () => ({ content: '', exists: false })),
    adminToolsets: vi.fn(async () => []),
    botProfiles: vi.fn(async () => []),
    bots: vi.fn(async () => []),
    onBotCreateProgress: vi.fn(() => () => {}),
    botCreate: vi.fn()
  } as unknown as NissoApi
})

test('the open event opens the wizard anywhere in the app', async () => {
  render(<BotCreateHost />)
  expect(screen.queryByRole('dialog')).toBeNull()
  act(() => openBotCreate())
  expect(await screen.findByRole('dialog')).toBeInTheDocument()
})

test('CreatedBanner shows on the new bot only', () => {
  justCreated.mark({ id: 'piper', name: 'Piper', telegram: false, templateId: null })
  render(
    <>
      <CreatedBanner profile="piper" />
      <CreatedBanner profile="other" />
    </>
  )
  expect(screen.getAllByText(/Piper is ready/)).toHaveLength(1)
})
