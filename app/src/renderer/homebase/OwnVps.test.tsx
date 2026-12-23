import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { NissoApi } from '../../shared/ipc'
import type { OwnVpsState } from '../../shared/own-vps'
import { OwnVpsSetup } from './OwnVps'

const EMPTY: OwnVpsState = { owner: 'Anna', assistant: { name: '', tone: 'concise', business: '', ready: false }, model: null, bots: [] }
function mount(o: { state?: OwnVpsState; fail?: string; claudeIn?: boolean } = {}) {
  let st = o.state ?? EMPTY
  const calls: [string, unknown][] = []
  const own = vi.fn(async (op: string, arg?: unknown): Promise<unknown> => {
    calls.push([op, arg])
    if (op === o.fail) throw new Error('no answer')
    if (op === 'state') return st
    if (op === 'choices')
      return { brands: [{ brand: 'claude', subscription: { provider: 'claude-subscription-directsdk-experimental', flow: 'claude-cli' }, key: { provider: 'anthropic', keyUrl: null } }, { brand: 'openai', subscription: { provider: 'openai-codex', flow: 'device' }, key: null }], others: [] }
    if (op === 'key' || op === 'use') return (st = { ...st, model: { provider: (arg as { provider: string }).provider, model: 'model-1' } })
    if (op === 'assistant') return { kept: false, owner: false }
    if (op === 'device') return { sessionId: 's', userCode: 'ABCD-1234', verificationUrl: 'https://auth.openai.com/x', expiresIn: 900 }
    if (op === 'poll') return { status: 'approved' }
    st = { ...st, bots: [{ id: 'writer', name: 'Writer', about: 'writes' }] }
    return { id: 'writer', warnings: [] }
  })
  const api = { homebaseOwnVps: own, openExternal: vi.fn(async () => undefined), homebaseVpsClaudeStatus: vi.fn(async () => ({ installed: true, outdated: false, loggedIn: !!o.claudeIn, plan: 'Claude Max', version: '1' })) }
  window.nisso = api as unknown as NissoApi
  render(<OwnVpsSetup />)
  return { api, own, calls }
}

test('the assistant is saved with what was typed', async () => {
  const { own } = mount()
  fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Mira' } })
  fireEvent.click(screen.getByRole('button', { name: 'Friendly' }))
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(own).toHaveBeenCalledWith('assistant', { owner: 'Anna', name: 'Mira', tone: 'friendly', business: '' }))
  expect(await screen.findByText('Saved.')).toBeInTheDocument()
})

test('no model, no bots; a key sets the model, is cleared, and then a bot can be added', async () => {
  const { own } = mount()
  const add = await screen.findByRole('button', { name: 'Add: Writer' })
  expect(add).toBeDisabled()
  const key = await screen.findByLabelText('API key (Claude)')
  fireEvent.change(key, { target: { value: 'sk-1' } })
  fireEvent.click(screen.getByRole('button', { name: 'Check and save' }))
  await waitFor(() => expect(own).toHaveBeenCalledWith('key', { provider: 'anthropic', key: 'sk-1' }))
  expect(await screen.findByText('In use now: model-1')).toBeInTheDocument()
  expect(key).toHaveValue('')
  await waitFor(() => expect(add).toBeEnabled())
  fireEvent.click(add)
  await waitFor(() => expect(own).toHaveBeenCalledWith('bot', { template: 'writer' }))
  expect(await screen.findByText('writes')).toBeInTheDocument()
})

test('signed in to Claude: one press makes it the model', async () => {
  const { own } = mount({ claudeIn: true })
  const row = await screen.findByText('Let the bots work with this')
  fireEvent.click(within(row.closest('.st-group') as HTMLElement).getByRole('button', { name: 'Use this' }))
  await waitFor(() => expect(own).toHaveBeenCalledWith('use', { provider: 'claude-subscription-directsdk-experimental' }))
  await waitFor(() => expect(screen.queryByText('Let the bots work with this')).toBeNull())
})

test('ChatGPT: the code is shown, and the approval sets the model', async () => {
  const { api, own } = mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Sign in with ChatGPT' }))
  expect(await screen.findByText('ABCD-1234')).toBeInTheDocument()
  expect(api.openExternal).toHaveBeenCalledWith('https://auth.openai.com/x')
  await waitFor(() => expect(own).toHaveBeenCalledWith('use', { provider: 'openai-codex' }), { timeout: 5000 })
})

test('a VPS that does not answer: the reason, and a new try', async () => {
  const { own } = mount({ fail: 'state' })
  expect(await screen.findByRole('alert')).toHaveTextContent('no answer')
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  await waitFor(() => expect(own.mock.calls.filter((c) => c[0] === 'state')).toHaveLength(2))
})
