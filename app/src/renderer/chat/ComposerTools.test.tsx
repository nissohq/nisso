import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { NissoApi } from '../../shared/ipc'
import { ComposerTools } from './ComposerTools'

const OPTIONS = {
  model: 'claude-sonnet-4-6',
  provider: 'anthropic',
  providers: [
    { slug: 'anthropic', name: 'Anthropic', isCurrent: true, models: ['claude-sonnet-4-6', 'claude-opus-4-1'] },
    { slug: 'openrouter', name: 'OpenRouter', isCurrent: false, models: ['gpt-5', 'llama-4'] }
  ]
}

function mount(hasSession: boolean, over: Record<string, unknown> = {}) {
  const api = {
    adminModelInfo: vi.fn(async () => ({ model: 'claude-sonnet-4-6', provider: 'anthropic', effectiveContextLength: 200000, capabilities: { vision: true, foo: false, context_window: 200000, model_family: 'claude' }, effort: 'medium' })),
    adminModelOptions: vi.fn(async () => OPTIONS),
    adminSetModel: vi.fn(async () => ({ ok: true })),
    adminSetModelEffort: vi.fn(async () => ({ ok: true })),
    ...over
  }
  window.nisso = api as unknown as NissoApi
  const onModelChosen = vi.fn()
  const view = render(<ComposerTools profile="default" hasSession={hasSession} onModelChosen={onModelChosen} />)
  return { api, onModelChosen, view }
}

async function openSwitcher() {
  const trigger = await screen.findByRole('combobox', { name: /^Model:/ })
  fireEvent.keyDown(trigger, { key: 'ArrowDown' })
  return screen.findByRole('listbox')
}

/** Pick a model through the assistant-ui model-selector list. */
async function pick(name: string) {
  await openSwitcher()
  fireEvent.click(await screen.findByRole('option', { name }))
}

test('composer has no capability badge row', async () => {
  mount(false)
  await openSwitcher()
  for (const t of ['vision', 'supports_tools', 'supports_vision', 'supports_reasoning', 'context_window', 'max_output_tokens', 'model_family']) {
    expect(screen.queryByText(t)).toBeNull()
  }
})

test('compact model control shows "<model> · <profile>" and opens the switcher', async () => {
  mount(false)
  const btn = await screen.findByRole('combobox', { name: /^Model: claude-sonnet-4-6 · Default/ })
  expect(btn).toHaveTextContent('claude-sonnet-4-6 · Default')
  expect(screen.queryByRole('listbox')).toBeNull()
  await openSwitcher()
  expect(screen.getByRole('option', { name: 'claude-sonnet-4-6' })).toBeInTheDocument()
})

test('the model\'s context window goes to the context meter slot', async () => {
  window.nisso = {
    adminModelInfo: vi.fn(async () => ({ model: 'm', provider: 'anthropic', effectiveContextLength: 200000, capabilities: {}, effort: 'medium' })),
    adminModelOptions: vi.fn(async () => OPTIONS)
  } as unknown as NissoApi
  const renderContext = vi.fn((w: number) => <span>ablak {w}</span>)
  render(<ComposerTools profile="default" hasSession={false} onModelChosen={() => {}} renderContext={renderContext} />)
  expect(await screen.findByText('ablak 200000')).toBeInTheDocument()
  expect(screen.queryByText('200k tokens')).toBeNull()
})

test('new conversation: only current-provider models, no provider select', async () => {
  mount(false)
  await openSwitcher()
  expect(screen.queryByLabelText('Provider')).toBeNull()
  expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['claude-sonnet-4-6', 'claude-opus-4-1'])
  expect(screen.queryByRole('option', { name: 'gpt-5' })).toBeNull()
})

test('existing conversation: provider switching is kept', async () => {
  const { api } = mount(true)
  await openSwitcher()
  const providers = screen.getByRole('radiogroup', { name: 'Provider' })
  expect(within(providers).getByRole('radio', { name: 'Anthropic' })).toHaveAttribute('aria-checked', 'true')
  // every provider shows its logo (Anthropic -> the Claude mark)
  expect(providers.querySelectorAll('svg.provider-logo')).toHaveLength(2)
  fireEvent.click(within(providers).getByRole('radio', { name: 'OpenRouter' }))
  expect(within(screen.getByRole('listbox')).getAllByRole('option').map((o) => o.textContent)).toEqual(['gpt-5', 'llama-4'])
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(api.adminSetModel).toHaveBeenCalledWith('openrouter', 'gpt-5', false, 'default'))
})

test('renders nothing when model options fail', async () => {
  const { api, view } = mount(false, { adminModelOptions: vi.fn().mockRejectedValue(new Error('x')) })
  await waitFor(() => expect(api.adminModelOptions).toHaveBeenCalled())
  await new Promise((r) => setTimeout(r, 0))
  expect(view.container).toBeEmptyDOMElement()
})

test('new conversation: choosing a model does not call the server', async () => {
  const { api, onModelChosen } = mount(false)
  await pick('claude-opus-4-1')
  expect(onModelChosen).toHaveBeenCalledWith('claude-opus-4-1')
  expect(api.adminSetModel).not.toHaveBeenCalled()
})

test('existing conversation: choosing a model calls adminSetModel and shows note', async () => {
  const { api, onModelChosen } = mount(true)
  await pick('claude-opus-4-1')
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(api.adminSetModel).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(api.adminSetModel).toHaveBeenCalledWith('anthropic', 'claude-opus-4-1', false, 'default'))
  expect(await screen.findByText('Applies to new sessions.')).toBeInTheDocument()
  expect(onModelChosen).not.toHaveBeenCalled()
})

test('confirm_required resends with confirm flag', async () => {
  const adminSetModel = vi.fn().mockResolvedValueOnce({ confirmRequired: true, message: 'Switch for sure?' }).mockResolvedValueOnce({ ok: true })
  mount(true, { adminSetModel })
  await pick('claude-opus-4-1')
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  expect(await screen.findByText('Switch for sure?')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(adminSetModel).toHaveBeenLastCalledWith('anthropic', 'claude-opus-4-1', true, 'default'))
  expect(await screen.findByText('Applies to new sessions.')).toBeInTheDocument()
})

test('renders nothing when model info fails', async () => {
  const { api, view } = mount(false, { adminModelInfo: vi.fn().mockRejectedValue(new Error('x')) })
  await waitFor(() => expect(api.adminModelInfo).toHaveBeenCalled())
  await new Promise((r) => setTimeout(r, 0))
  expect(view.container).toBeEmptyDOMElement()
})

test('effort selector is separate and sets effort via adminSetModelEffort', async () => {
  const { api, onModelChosen } = mount(true)
  await openSwitcher()
  const group = screen.getByRole('radiogroup', { name: 'Effort' })
  expect(within(group).getByRole('radio', { name: 'Medium' })).toBeChecked()
  fireEvent.click(within(group).getByRole('radio', { name: 'High' }))
  await waitFor(() => expect(api.adminSetModelEffort).toHaveBeenCalledWith('high', 'default'))
  expect(await screen.findByText('Applies to new sessions.')).toBeInTheDocument()
  expect(within(group).getByRole('radio', { name: 'High' })).toBeChecked()
  // the model is untouched
  expect(api.adminSetModel).not.toHaveBeenCalled()
  expect(onModelChosen).not.toHaveBeenCalled()
})

test('effort works for a new conversation too (profile scope) and a failure is shown quietly', async () => {
  const adminSetModelEffort = vi.fn().mockRejectedValue(new Error('[http] The engine returned an error (500).'))
  mount(false, { adminSetModelEffort })
  await openSwitcher()
  fireEvent.click(screen.getByRole('radio', { name: 'Low' }))
  expect(await screen.findByRole('alert')).toBeInTheDocument()
  expect(screen.getByRole('radio', { name: 'Medium' })).toBeChecked()
})

test('model selector does not set effort', async () => {
  const { api } = mount(true)
  await pick('claude-opus-4-1')
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(api.adminSetModel).toHaveBeenCalled())
  expect(api.adminSetModelEffort).not.toHaveBeenCalled()
})
