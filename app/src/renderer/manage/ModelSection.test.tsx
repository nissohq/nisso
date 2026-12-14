import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { NissoApi } from '../../shared/ipc'
import { ManagedProfileContext } from './ManagedProfile'
import { ModelSection } from './ModelSection'

const OPTIONS = {
  model: 'claude-sonnet-4-6',
  provider: 'anthropic',
  providers: [
    { slug: 'anthropic', name: 'Anthropic', isCurrent: true, models: ['claude-sonnet-4-6', 'claude-opus-4-1'] },
    { slug: 'openrouter', name: 'OpenRouter', isCurrent: false, models: ['gpt-5', 'llama-4'] }
  ]
}

function mount(over: Record<string, unknown> = {}) {
  const api = {
    adminModelInfo: vi.fn(async () => ({ model: 'claude-sonnet-4-6', provider: 'anthropic', effectiveContextLength: 200000, capabilities: {} })),
    adminModelOptions: vi.fn(async () => OPTIONS),
    adminSetModel: vi.fn(async () => ({ ok: true })),
    ...over
  }
  window.nisso = api as unknown as NissoApi
  render(
    <ManagedProfileContext.Provider value={{ profile: 'default', setProfile: () => {} }}>
      <ModelSection />
    </ManagedProfileContext.Provider>
  )
  return api
}

test('shows current model, provider and context window', async () => {
  mount({ adminModelInfo: vi.fn(async () => ({ model: 'm', provider: 'p', effectiveContextLength: 200000, capabilities: {} })) })
  expect(await screen.findByText('m', { selector: '.settings-current *' })).toBeInTheDocument()
  expect(screen.getByText('p', { selector: '.settings-current *' })).toBeInTheDocument()
  expect(screen.getByText('200k tokens')).toBeInTheDocument()
})

test('renders capability badges from truthy capabilities', async () => {
  mount({ adminModelInfo: vi.fn(async () => ({ model: 'm', provider: 'p', effectiveContextLength: 0, capabilities: { vision: true, tools: true, foo: false, context_window: 200000, model_family: 'claude' } })) })
  expect(await screen.findByText('vision')).toBeInTheDocument()
  expect(screen.getByText('tools')).toBeInTheDocument()
  expect(screen.queryByText('foo')).toBeNull()
  expect(screen.queryByText('context_window')).toBeNull()
  expect(screen.queryByText('model_family')).toBeNull()
})

test('model section shows unavailable on error', async () => {
  mount({ adminModelOptions: vi.fn().mockRejectedValue(new Error('x')) })
  expect(await screen.findByText('Unavailable.')).toBeInTheDocument()
})

test('model change requires confirm', async () => {
  const api = mount()
  await screen.findByLabelText('Provider')
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'claude-opus-4-1' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(api.adminSetModel).not.toHaveBeenCalled()
  expect(screen.getByText("Are you sure? This changes the bot's settings.")).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(api.adminSetModel).toHaveBeenCalledWith('anthropic', 'claude-opus-4-1', false, 'default'))
  expect(await screen.findByText('Applies to new sessions.')).toBeInTheDocument()
  await waitFor(() => expect(api.adminModelInfo).toHaveBeenCalledTimes(2))
})

test('Cancel cancels without calling the server', async () => {
  const api = mount()
  await screen.findByLabelText('Provider')
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'claude-opus-4-1' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('group', { name: 'Confirmation' })).toBeNull()
  expect(api.adminSetModel).not.toHaveBeenCalled()
})

test('provider change switches the model list', async () => {
  const api = mount()
  await screen.findByLabelText('Provider')
  fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'openrouter' } })
  expect(screen.getByRole('option', { name: 'gpt-5' })).toBeInTheDocument()
  expect(screen.getByLabelText('Model')).toHaveValue('gpt-5')
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(api.adminSetModel).toHaveBeenCalledWith('openrouter', 'gpt-5', false, 'default'))
})

test('confirm_required shows server message and resends with confirm flag', async () => {
  const api = mount({
    adminSetModel: vi.fn().mockResolvedValueOnce({ confirmRequired: true, message: 'Five times as expensive as the current model.' }).mockResolvedValueOnce({ ok: true })
  })
  await screen.findByLabelText('Provider')
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'claude-opus-4-1' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  expect(await screen.findByText('Five times as expensive as the current model.')).toBeInTheDocument()
  expect(api.adminSetModel).toHaveBeenCalledTimes(1)
  expect(screen.queryByText('Applies to new sessions.')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(api.adminSetModel).toHaveBeenLastCalledWith('anthropic', 'claude-opus-4-1', true, 'default'))
  expect(await screen.findByText('Applies to new sessions.')).toBeInTheDocument()
})

test('set model error is shown', async () => {
  mount({ adminSetModel: vi.fn().mockRejectedValue(new Error("Error invoking remote method 'x': Error: [http] did not work")) })
  await screen.findByLabelText('Provider')
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'claude-opus-4-1' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('did not work')
})

test('ConfirmRow is hidden while a save is in flight (no double send)', async () => {
  let resolve!: (v: { ok: true }) => void
  const api = mount({ adminSetModel: vi.fn(() => new Promise((r) => (resolve = r))) })
  await screen.findByLabelText('Provider')
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'claude-opus-4-1' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  const yes = screen.getByRole('button', { name: 'Yes' })
  fireEvent.click(yes)
  fireEvent.click(yes)
  expect(api.adminSetModel).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('group', { name: 'Confirmation' })).toBeNull()
  expect(screen.getByLabelText('Provider')).toBeDisabled()
  expect(screen.getByLabelText('Model')).toBeDisabled()
  await act(async () => resolve({ ok: true }))
})

test('server confirm resends the snapshotted model and cannot double send', async () => {
  let resolve2!: (v: { ok: true }) => void
  const api = mount({
    adminSetModel: vi.fn().mockResolvedValueOnce({ confirmRequired: true, message: 'Expensive.' }).mockImplementationOnce(() => new Promise((r) => (resolve2 = r)))
  })
  await screen.findByLabelText('Provider')
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'claude-opus-4-1' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  await screen.findByText('Expensive.')
  // changing a select closes the stale confirm; re-confirming sends the new model, never the old snapshot mixed in
  const yes = screen.getByRole('button', { name: 'Yes' })
  fireEvent.click(yes)
  fireEvent.click(yes)
  expect(api.adminSetModel).toHaveBeenCalledTimes(2)
  expect(api.adminSetModel).toHaveBeenLastCalledWith('anthropic', 'claude-opus-4-1', true, 'default')
  await act(async () => resolve2({ ok: true }))
})

test('selections made while the reply is pending cannot hijack the server confirm', async () => {
  let resolve1!: (v: unknown) => void
  const api = mount({ adminSetModel: vi.fn().mockImplementationOnce(() => new Promise((r) => (resolve1 = r))).mockResolvedValue({ ok: true }) })
  await screen.findByLabelText('Provider')
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'claude-opus-4-1' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'claude-sonnet-4-6' } }) // disabled: ignored by the browser, force anyway
  await act(async () => resolve1({ confirmRequired: true, message: 'Expensive.' }))
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(api.adminSetModel).toHaveBeenLastCalledWith('anthropic', 'claude-opus-4-1', true, 'default'))
})

test('model options reload after a successful save', async () => {
  const api = mount()
  await screen.findByLabelText('Provider')
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'claude-opus-4-1' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(api.adminModelOptions).toHaveBeenCalledTimes(2))
})

test('Save is disabled while the selection equals the current provider and model', async () => {
  mount()
  await screen.findByLabelText('Provider')
  const save = screen.getByRole('button', { name: 'Save' })
  expect(save).toBeDisabled()
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'claude-opus-4-1' } })
  expect(save).toBeEnabled()
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'claude-sonnet-4-6' } })
  expect(save).toBeDisabled()
  fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'openrouter' } })
  expect(save).toBeEnabled()
})
