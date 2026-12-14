import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ChatView } from '../ChatView'
import { mockChatApi } from '../testApi'

const approval = {
  id: 'srq-1',
  method: 'approval',
  params: { command: 'rm -rf ./tmp/cache', description: 'Delete the cache folder', choices: ['once', 'session', 'always', 'deny'] }
}
const clarify = {
  id: 'srq-2',
  method: 'clarify',
  params: {
    questions: [
      { qid: 'q1', question: 'Which version should I choose?', choices: ['Version A', 'Version B'] },
      { qid: 'q2', question: 'What should its title be?' }
    ]
  }
}

async function setup() {
  const m = mockChatApi()
  render(<ChatView storedId="s1" profile="default" />)
  await screen.findByText('Sum up the report!')
  return m
}

test('approval card buttons send choice', async () => {
  const m = await setup()
  m.request(approval)
  m.request(approval) // duplicate delivery: one card
  expect(await screen.findByText('rm -rf ./tmp/cache')).toBeInTheDocument()
  expect(screen.getAllByText('rm -rf ./tmp/cache')).toHaveLength(1)
  expect(screen.getByText('Delete the cache folder')).toBeInTheDocument()
  for (const name of ['Allow once', 'Allow for this session', 'Always', 'Deny']) {
    expect(screen.getByRole('button', { name })).toBeInTheDocument()
  }
  await userEvent.click(screen.getByRole('button', { name: 'Allow for this session' }))
  expect(m.api.chatRespond).toHaveBeenCalledWith('srq-1', { choice: 'session' })
  await waitFor(() => expect(screen.queryByText('rm -rf ./tmp/cache')).toBeNull())

  for (const [name, choice] of [['Allow once', 'once'], ['Always', 'always'], ['Deny', 'deny']] as const) {
    m.request({ ...approval, id: `srq-${choice}` })
    await userEvent.click(await screen.findByRole('button', { name }))
    expect(m.api.chatRespond).toHaveBeenCalledWith(`srq-${choice}`, { choice })
  }
})

test('approval card renders via the assistant-ui element and honours restricted choices', async () => {
  const m = await setup()
  m.request({ ...approval, params: { ...approval.params, choices: ['once', 'deny'] } })
  expect(await screen.findByRole('group', { name: 'Approval needed' })).toHaveAttribute('data-slot', 'approval-card')
  expect(screen.queryByRole('button', { name: 'Always' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Allow for this session' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Deny' }))
  expect(m.api.chatRespond).toHaveBeenCalledWith('srq-1', { choice: 'deny' })
})

test('approval card keeps multi-line command whitespace', async () => {
  const m = await setup()
  const cmd = 'for f in *; do\n  rm "$f"\ndone'
  m.request({ ...approval, params: { ...approval.params, command: cmd } })
  const el = await screen.findByText((_, n) => n?.textContent === cmd && n.className.includes('font-mono'))
  expect(el.className).toContain('whitespace-pre-wrap')
  expect(el.className).toContain('[overflow-wrap:anywhere]')
})

test('clarify card sends answers; Skip sends empty result', async () => {
  const m = await setup()
  m.request(clarify)
  expect(await screen.findByText('Which version should I choose?')).toBeInTheDocument()
  const send = screen.getByRole('button', { name: 'Send the answer' })
  expect(send).toBeDisabled()
  await userEvent.click(screen.getByRole('button', { name: 'Version B' }))
  expect(screen.getByRole('button', { name: 'Version B' })).toHaveAttribute('aria-pressed', 'true')
  await userEvent.type(screen.getByRole('textbox', { name: 'What should its title be?' }), 'Winter sale')
  expect(send).toBeEnabled()
  await userEvent.click(send)
  expect(m.api.chatRespond).toHaveBeenCalledWith('srq-2', { answers: { q1: 'Version B', q2: 'Winter sale' }, outcome: 'submitted' })
  await waitFor(() => expect(screen.queryByText('Which version should I choose?')).toBeNull())

  m.request({ ...clarify, id: 'srq-3' })
  await userEvent.click(await screen.findByRole('button', { name: 'Skip' }))
  expect(m.api.chatRespond).toHaveBeenCalledWith('srq-3', {})
})

test('pending requests from chatOpen show; request.cancel drops the card', async () => {
  const m = mockChatApi({ pending: [approval] })
  render(<ChatView storedId="s1" profile="default" />)
  expect(await screen.findByText('rm -rf ./tmp/cache')).toBeInTheDocument()
  m.request(approval) // the same request re-listed after open
  expect(screen.getAllByText('rm -rf ./tmp/cache')).toHaveLength(1)
  m.emit('request.cancel', { id: 'srq-1' })
  await waitFor(() => expect(screen.queryByText('rm -rf ./tmp/cache')).toBeNull())
})

test('a stale request answer removes the card and shows no error', async () => {
  const m = await setup()
  m.api.chatRespond.mockRejectedValueOnce(new Error("Error invoking remote method 'nisso:chatRespond': Error: ⟦chat.notActive⟧{}"))
  m.request(approval)
  await userEvent.click(await screen.findByRole('button', { name: 'Always' }))
  await waitFor(() => expect(screen.queryByText('rm -rf ./tmp/cache')).toBeNull())
  expect(screen.queryByRole('alert')).toBeNull()
})

const setMobile = (on: boolean) => {
  const w = window as unknown as { __NISSO_MOBILE__?: boolean }
  if (on) w.__NISSO_MOBILE__ = true
  else delete w.__NISSO_MOBILE__
}

test('sudo shows a masked password card; Enter sends the value and clears the field', async () => {
  const m = await setup()
  m.request({ id: 'srq-s', method: 'sudo', params: { command: 'sudo apt install ffmpeg' } })
  m.request({ id: 'srq-s', method: 'sudo', params: { command: 'sudo apt install ffmpeg' } })
  expect(await screen.findByText('sudo apt install ffmpeg')).toBeInTheDocument()
  expect(screen.getAllByText('sudo apt install ffmpeg')).toHaveLength(1)
  const field = screen.getByLabelText('Sudo password')
  expect(field).toHaveAttribute('type', 'password')
  expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled()
  await userEvent.type(field, 'secret123{Enter}')
  expect(m.api.chatRespond).toHaveBeenCalledWith('srq-s', { value: 'secret123' })
  expect(m.api.chatRespond).toHaveBeenCalledTimes(1)
  await waitFor(() => expect(screen.queryByText('sudo apt install ffmpeg')).toBeNull())
})

test('secret shows the prompt and key name; Deny sends an empty value', async () => {
  const m = await setup()
  m.request({ id: 'srq-k', method: 'secret', params: { prompt: 'Enter the OpenAI key', env_var: 'OPENAI_API_KEY' } })
  expect(await screen.findByText('Enter the OpenAI key')).toBeInTheDocument()
  expect(screen.getByLabelText('OPENAI_API_KEY')).toHaveAttribute('type', 'password')
  await userEvent.click(screen.getByRole('button', { name: 'Deny' }))
  expect(m.api.chatRespond).toHaveBeenCalledWith('srq-k', { value: '' })
  await waitFor(() => expect(screen.queryByText('Enter the OpenAI key')).toBeNull())
})

test('vault.save_login asks for identifier + masked password and sends them as JSON', async () => {
  const m = await setup()
  m.request({ id: 'srq-l', method: 'vault.save_login', params: { origin: 'https://www.tiktok.com', site: 'www.tiktok.com' } })
  expect(await screen.findByText('www.tiktok.com')).toBeInTheDocument()
  const pw = screen.getByLabelText('Password')
  expect(pw).toHaveAttribute('type', 'password')
  await userEvent.type(screen.getByLabelText('Email or username'), 'a@b.hu')
  expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled()
  await userEvent.type(pw, 'secret{Enter}')
  expect(m.api.chatRespond).toHaveBeenCalledWith('srq-l', { value: JSON.stringify({ identifier: 'a@b.hu', password: 'secret' }) })
  await waitFor(() => expect(screen.queryByText('www.tiktok.com')).toBeNull())
})

test('vault.unlock_prompt and vault.code show a single masked field', async () => {
  const m = await setup()
  m.request({ id: 'srq-u', method: 'vault.unlock_prompt', params: { backend: 'bitwarden', display_name: 'Bitwarden' } })
  expect(await screen.findByLabelText('Bitwarden master password')).toHaveAttribute('type', 'password')
  await userEvent.type(screen.getByLabelText('Bitwarden master password'), 'mester{Enter}')
  expect(m.api.chatRespond).toHaveBeenCalledWith('srq-u', { value: 'mester' })
  m.request({ id: 'srq-c', method: 'vault.code', params: { site: 'www.tiktok.com', hint: 'It came in a text message' } })
  expect(await screen.findByText('It came in a text message')).toBeInTheDocument()
  await userEvent.type(screen.getByLabelText('Code'), '123456{Enter}')
  expect(m.api.chatRespond).toHaveBeenCalledWith('srq-c', { value: '123456' })
})

test('on the phone a password prompt is left for the Mac: a notice, no card, no answer', async () => {
  setMobile(true)
  try {
    const m = await setup()
    m.request({ id: 'srq-s', method: 'sudo', params: { command: 'sudo ls' } })
    m.request({ id: 'srq-s', method: 'sudo', params: { command: 'sudo ls' } })
    expect(await screen.findByText('The bot asks for a password; enter it on the Mac.')).toBeInTheDocument()
    expect(screen.getAllByText('The bot asks for a password; enter it on the Mac.')).toHaveLength(1)
    expect(screen.queryByText('sudo ls')).toBeNull()
    expect(m.api.chatRespond).not.toHaveBeenCalled()
  } finally {
    setMobile(false)
  }
})

test("a guest's approval shows every part whole", async () => {
  const m = await setup()
  const long = 'x'.repeat(5000)
  m.request({ id: 'srq-g', method: 'approval', params: { command: long, description: 'why', tool_name: 'terminal', choices: ['once', 'deny'], asked: [{ kind: 'tool', text: 'terminal' }, { kind: 'command', text: long }, { kind: 'argument', name: 'cwd', text: '/x' }, { kind: 'reason', text: 'why' }] } })
  expect(await screen.findByText('cwd')).toBeInTheDocument()
  expect(screen.getAllByRole('definition').map((e) => e.textContent)).toEqual(['terminal', long, '/x', 'why'])
  for (const x of ['Tool', 'terminal', '/x', 'why']) expect(screen.getByText(x)).toBeInTheDocument()
})

test('what is masked is said to be, and can only be refused', async () => {
  const m = await setup()
  m.request({ id: 'srq-g', method: 'approval', params: { choices: ['deny'], hidden: true, asked: [{ kind: 'command', text: '***' }] } })
  expect(await screen.findByText(/you can only refuse it/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull()
})
