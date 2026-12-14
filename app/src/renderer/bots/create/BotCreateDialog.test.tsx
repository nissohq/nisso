import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { CreateBotInput, CreateBotResult, CreateProgress } from '../../../shared/bots'
import type { NissoApi } from '../../../shared/ipc'
import { NavProvider, type Nav } from '../../shell/Nav'
import { templateById } from '../../../shared/bot-templates'
import { BotCreateDialog } from './BotCreateDialog'
import { createRunStore, timing } from './run'
import { APP_NAMES } from '../../../shared/coexist'

const prof = (name: string, isDefault = false) => ({ name, displayName: isDefault ? 'Nisso' : '', isDefault, model: null, provider: null, skillCount: 3, description: null })

function mount(over: Partial<Record<keyof NissoApi, unknown>> = {}) {
  let push: ((p: CreateProgress) => void) | null = null
  const api = {
    adminProfiles: vi.fn(async () => [prof('default', true), prof('vesper')]),
    adminModelInfo: vi.fn(async () => ({ model: 'claude-opus-5-5', provider: 'anthropic', effort: 'medium', effectiveContextLength: 0, capabilities: {} })),
    adminModelOptions: vi.fn(async () => ({
      model: 'claude-opus-5-5',
      provider: 'anthropic',
      providers: [{ slug: 'anthropic', name: 'Anthropic', isCurrent: true, usage: [], models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5'] }]
    })),
    adminMessagingPlatforms: vi.fn(async () => []),
    adminSkills: vi.fn(async () => [...templateById('ppc').keepSkills, 'other'].map((name) => ({ name, description: '', category: null, enabled: true, locked: false, usage: 0, provenance: 'hub' }))),
    adminMcpServers: vi.fn(async () => [
      { name: 'clarity', transport: 'http', url: 'https://clarity', command: null, enabled: true, tools: null, source: 'config', plugin: null },
      { name: `${APP_NAMES.appMcp}`, transport: 'http', url: 'http://127.0.0.1', command: null, enabled: true, tools: null, source: 'config', plugin: null }
    ]),
    adminSoul: vi.fn(async () => ({ content: '', exists: false })),
    adminToolsets: vi.fn(async () => []),
    botProfiles: vi.fn(async () => []),
    bots: vi.fn(async () => []),
    onBotCreateProgress: vi.fn((cb: (p: CreateProgress) => void) => {
      push = cb
      return () => {
        push = null
      }
    }),
    botCreate: vi.fn(),
    botGatewayStart: vi.fn(async () => ({ ok: true, already: false })),
    adminUpdatePlatform: vi.fn(async () => {}),
    ...over
  }
  window.nisso = api as unknown as NissoApi
  const nav = { route: 'bots', navigate: vi.fn(), openSession: vi.fn(), openBot: vi.fn(), openFile: vi.fn(), consumeReveal: vi.fn() } as unknown as Nav & { openBot: ReturnType<typeof vi.fn> }
  const onCreated = vi.fn()
  const onClose = vi.fn()
  render(
    <NavProvider value={nav}>
      <BotCreateDialog open onClose={onClose} onCreated={onCreated} />
    </NavProvider>
  )
  return { api, nav, onCreated, onClose, push: (p: CreateProgress) => push?.(p) }
}

const typeName = async (v: string) => {
  await screen.findByText('PPC analyst')
  await waitFor(() => expect(window.nisso.adminProfiles).toHaveBeenCalled())
  await act(async () => {})
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: v } })
}

const steps = (id: string, status: CreateProgress['status'] = 'done'): CreateProgress[] =>
  (['profile', 'soul', 'model', 'access', 'channel', 'gateway', 'routine', 'appMcp'] as const).map((step) => ({ id, step, status, ms: 100 }))

afterEach(() => {
  createRunStore.clear()
})

test('a taken name shows the mockup error and blocks Next', async () => {
  mount()
  await typeName('Vesper')
  expect(await screen.findByRole('alert')).toHaveTextContent('There is already a bot named Vesper. Pick another name, or open its page ›')
  expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
  expect(screen.queryByRole('button', { name: 'Go to the summary' })).toBeNull()
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Piper' } })
  expect(screen.getByText('Id: piper')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled()
})

test('jump to the summary; skipped channel and routine show as skipped', async () => {
  mount()
  await typeName('Piper')
  fireEvent.click(screen.getByRole('button', { name: /^5Channel/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Skip' }))
  expect(screen.getByText('First routine')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Skip' }))
  expect(screen.getByText('This is how it is created. Click any row to go back to it.')).toBeInTheDocument()
  expect(screen.getByText('Skipped: reachable only in the app')).toBeInTheDocument()
  expect(screen.getAllByText('Skipped').length).toBeGreaterThan(0)
  expect(screen.getByText(/Without a channel no gateway is needed/)).toBeInTheDocument()
})

test('create: progress events render, success opens the bot page', async () => {
  let resolve!: (r: CreateBotResult) => void
  const m = mount({ botCreate: vi.fn(() => new Promise<CreateBotResult>((r) => (resolve = r))) })
  await typeName('Piper')
  fireEvent.click(screen.getByRole('button', { name: 'Go to the summary' }))
  fireEvent.click(screen.getByRole('button', { name: 'Create bot' }))
  const input = (m.api.botCreate as ReturnType<typeof vi.fn>).mock.calls[0][0] as CreateBotInput
  expect(input).toMatchObject({ id: 'piper', displayName: 'Piper', model: null, telegram: null, source: { kind: 'template', templateId: 'ppc' }, mcpEnabled: { clarity: true } })
  expect(input.mcpEnabled).not.toHaveProperty(`${APP_NAMES.appMcp}`)
  expect(await screen.findByText('Creating Piper…')).toBeInTheDocument()
  act(() => m.push({ id: 'piper', step: 'profile', status: 'done', detail: '~/.hermes/profiles/piper · config.yaml, keys copied', ms: 800 }))
  act(() => m.push({ id: 'piper', step: 'soul', status: 'running' }))
  expect(screen.getByText('~/.hermes/profiles/piper · config.yaml, keys copied')).toBeInTheDocument()
  expect(screen.getByText('0.8s')).toBeInTheDocument()
  expect(screen.getByText('Saving personality and description…')).toBeInTheDocument()
  await act(async () => resolve({ id: 'piper', created: true, steps: steps('piper'), warnings: [] }))
  await waitFor(() => expect(m.nav.openBot).toHaveBeenCalledWith('piper', 'overview'))
  expect(m.onCreated).toHaveBeenCalledWith('piper')
})

test('gateway failure: the three buttons; retry that connects opens the bot', async () => {
  timing.pollMs = 0
  const failed = steps('piper').map((s) =>
    s.step === 'gateway' ? { ...s, status: 'failed' as const, detail: 'Stopped: another gateway is already listening on this token (Conflict: terminated by other getUpdates request).' } : s
  )
  const m = mount({
    botCreate: vi.fn(async () => ({ id: 'piper', created: true, steps: failed, warnings: [] })),
    adminMessagingPlatforms: vi.fn(async (p?: string) => (p === 'piper' ? [{ id: 'telegram', state: 'connected', errorMessage: null }] : []))
  })
  await typeName('Piper')
  fireEvent.click(screen.getByRole('button', { name: 'Go to the summary' }))
  fireEvent.click(screen.getByRole('button', { name: 'Create bot' }))
  expect(await screen.findByText('Piper was created, one step failed')).toBeInTheDocument()
  expect(screen.getByText(/Telegram gives a token to only one bot at a time/i)).toBeInTheDocument()
  const foot = screen.getByRole('button', { name: 'Retry' }).parentElement!
  expect(within(foot).getByRole('button', { name: 'Continue without a channel' })).toBeInTheDocument()
  expect(within(foot).getByRole('button', { name: 'Replace the token' })).toBeInTheDocument()
  expect(m.nav.openBot).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(m.nav.openBot).toHaveBeenCalledWith('piper', 'overview'))
  expect(m.api.botGatewayStart).toHaveBeenCalledWith('piper')
  expect(m.api.botCreate).toHaveBeenCalledTimes(1)
  timing.pollMs = 2000
})

test('Continue without a channel turns Telegram off for the bot and opens it', async () => {
  const failed = steps('piper').map((s) => (s.step === 'gateway' ? { ...s, status: 'failed' as const, detail: 'Telegram did not connect within 20 s.' } : s))
  const m = mount({ botCreate: vi.fn(async () => ({ id: 'piper', created: true, steps: failed, warnings: [] })) })
  await typeName('Piper')
  fireEvent.click(screen.getByRole('button', { name: 'Go to the summary' }))
  fireEvent.click(screen.getByRole('button', { name: 'Create bot' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Continue without a channel' }))
  await waitFor(() => expect(m.nav.openBot).toHaveBeenCalledWith('piper', 'overview'))
  expect(m.api.adminUpdatePlatform).toHaveBeenCalledWith('telegram', { enabled: false }, 'piper')
})

test('a failed profile step keeps the wizard: back to the settings', async () => {
  const res = steps('piper', 'pending').map((s) => (s.step === 'profile' ? { ...s, status: 'failed' as const, detail: 'There is already such a profile.' } : s))
  mount({ botCreate: vi.fn(async () => ({ id: 'piper', created: false, steps: res, warnings: [] })) })
  await typeName('Piper')
  fireEvent.click(screen.getByRole('button', { name: 'Go to the summary' }))
  fireEvent.click(screen.getByRole('button', { name: 'Create bot' }))
  expect(await screen.findByText('Piper was not created')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Back to the settings' }))
  expect(screen.getByLabelText('Name')).toHaveValue('Piper')
})
