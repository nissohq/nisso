import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { InboxItem } from '../../shared/inbox'
import type { NissoApi } from '../../shared/ipc'
import { InlineAnswer } from './InlineAnswer'

const NOW = Math.floor(Date.now() / 1000)
const item = (o: Partial<InboxItem>): InboxItem => ({ key: 'k1', kind: 'approval', title: 'T', who: 'alfa', at: NOW, ...o })

function setup(extra: Record<string, unknown> = {}) {
  const api = {
    chatRespond: vi.fn(async () => {}),
    inboxCloseNoAnswer: vi.fn(async () => {}),
    inboxReleaseStuck: vi.fn(async () => {}),
    inboxRestartStuck: vi.fn(async () => {}),
    inboxAnswerBlocked: vi.fn(async () => {}),
    requestChanges: vi.fn(async () => {}),
    approve: vi.fn(async () => {}),
    inboxReject: vi.fn(async () => {}),
    markRead: vi.fn(async () => {}),
    botProfiles: vi.fn(async () => []),
    bots: vi.fn(async () => []),
    ...extra
  } as unknown as NissoApi
  window.nisso = api
  return api
}

test('approval shows only offered choices and sends {choice}', async () => {
  const api = setup()
  render(<InlineAnswer item={item({ kind: 'chat-approval', requestId: 'r1', request: { method: 'approval', choices: ['once', 'deny'] } })} />)
  expect(screen.queryByRole('button', { name: 'Always' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Once' }))
  expect(api.chatRespond).toHaveBeenCalledWith('r1', { choice: 'once' })
  expect(screen.getByRole('button', { name: 'Reject' })).toBeInTheDocument()
})

test('approval shows every part of what is being allowed', () => {
  setup()
  const asked = [{ kind: 'tool' as const, text: 'terminal' }, { kind: 'command' as const, text: 'rm -rf /tmp/x' }, { kind: 'argument' as const, name: 'cwd', text: '/x' }]
  render(<InlineAnswer item={item({ kind: 'chat-approval', requestId: 'r1', request: { method: 'approval', choices: ['once', 'deny'], asked } })} />)
  expect(screen.getAllByRole('term').map((e) => e.textContent)).toEqual(['Tool', 'Command', 'Argument: cwd'])
  expect(screen.getAllByRole('definition').map((e) => e.textContent)).toEqual(['terminal', 'rm -rf /tmp/x', '/x'])
  expect(screen.queryByRole('button', { name: 'Open in chat' })).toBeNull()
})

test('a cut approval can be refused here, or opened', async () => {
  const api = setup()
  const onOpen = vi.fn()
  render(<InlineAnswer onOpen={onOpen} item={item({ kind: 'chat-approval', requestId: 'r1', request: { method: 'approval', choices: ['once', 'deny'], cut: true, asked: [{ kind: 'command', text: 'x' }] } })} />)
  expect(screen.getByText(/only its beginning/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Once' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Open in chat' }))
  expect(onOpen).toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'Reject' }))
  expect(api.chatRespond).toHaveBeenCalledWith('r1', { choice: 'deny' })
})

test('clarify sends the chosen option', async () => {
  const api = setup()
  const request = { method: 'clarify', questions: [{ id: 'q1', question: 'Which one?', options: [{ label: 'A' }, { label: 'B', recommended: true }] }] }
  render(<InlineAnswer item={item({ kind: 'chat-approval', requestId: 'r2', request })} />)
  expect(screen.getByText('Recommended')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: /^B/ }))
  await userEvent.click(screen.getByRole('button', { name: 'Send' }))
  expect(api.chatRespond).toHaveBeenCalledWith('r2', { answers: { q1: 'B' }, outcome: 'submitted' })
})

test('number key 2 picks the second option', async () => {
  const api = setup()
  const request = { method: 'clarify', questions: [{ id: 'q1', question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }] }] }
  render(<InlineAnswer item={item({ kind: 'chat-approval', requestId: 'r2', request })} />)
  screen.getByRole('group').focus()
  await userEvent.keyboard('2')
  expect(screen.getByRole('button', { name: 'B' })).toHaveAttribute('aria-pressed', 'true')
  await userEvent.click(screen.getByRole('button', { name: 'Send' }))
  expect(api.chatRespond).toHaveBeenCalledWith('r2', { answers: { q1: 'B' }, outcome: 'submitted' })
})

test('secret request only offers opening the chat', async () => {
  setup()
  const onOpen = vi.fn()
  render(<InlineAnswer item={item({ kind: 'chat-approval', requestId: 'r3', request: { method: 'sudo' } })} onOpen={onOpen} />)
  expect(screen.queryByRole('button', { name: 'Once' })).toBeNull()
  expect(screen.queryByRole('textbox')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Open in chat' }))
  expect(onOpen).toHaveBeenCalled()
})

test('the folded dispatcher item offers no per-task restart or release', () => {
  setup()
  render(<InlineAnswer item={item({ kind: 'stuck', key: 'stuck:system:stranded', taskId: undefined, stuck: { kind: 'stranded_in_ready', severity: 'critical', detail: 'x', status: 'ready', more: 2 } })} />)
  expect(screen.queryByRole('button', { name: 'Restart' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Let go' })).toBeNull()
})

test('stuck release asks for confirmation first', async () => {
  const api = setup()
  render(<InlineAnswer item={item({ kind: 'stuck', taskId: 't1', stuck: { kind: 'stale_running', severity: 'error', detail: 'x', status: 'running', more: 0 } })} />)
  await userEvent.click(screen.getByRole('button', { name: 'Let go' }))
  expect(api.inboxReleaseStuck).not.toHaveBeenCalled()
  expect(screen.getByText('Sure? The task will be archived.')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Yes, let go' }))
  expect(api.inboxReleaseStuck).toHaveBeenCalledWith('k1')
})

test('close without answer needs confirmation and calls inboxCloseNoAnswer', async () => {
  const api = setup()
  render(<InlineAnswer item={item({ kind: 'blocked', taskId: 't', board: 'main' })} />)
  await userEvent.click(screen.getByRole('button', { name: 'Close without answering' }))
  expect(api.inboxCloseNoAnswer).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'Yes, close it' }))
  expect(api.inboxCloseNoAnswer).toHaveBeenCalledWith('k1', `at:${NOW}`)
})

test('what is no question is closed by its key alone', async () => {
  const api = setup()
  render(<InlineAnswer item={item({ kind: 'chat-approval', requestId: 'r1', request: { method: 'approval' } })} />)
  await userEvent.click(screen.getByRole('button', { name: 'Close without answering' }))
  await userEvent.click(screen.getByRole('button', { name: 'Yes, close it' }))
  expect(api.inboxCloseNoAnswer).toHaveBeenCalledWith('k1', undefined)
})

test('when another question comes, closing is asked about again', async () => {
  const api = setup()
  const ask = (askId: string) => item({ kind: 'ask', ask: { askId, question: `${askId}?`, expectsAnswer: true, profile: 'alfa' } })
  const { rerender } = render(<InlineAnswer item={ask('a1')} />)
  await userEvent.click(screen.getByRole('button', { name: 'Close without answering' }))
  rerender(<InlineAnswer item={ask('a2')} />)
  expect(screen.queryByRole('button', { name: 'Yes, close it' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Close without answering' }))
  await userEvent.click(screen.getByRole('button', { name: 'Yes, close it' }))
  expect(api.inboxCloseNoAnswer).toHaveBeenCalledExactlyOnceWith('k1', 'a2')
})

test('a failed chatRespond shows the error and keeps the card', async () => {
  setup({ chatRespond: vi.fn(async () => { throw new Error('The request is no longer active') }) })
  render(<InlineAnswer item={item({ kind: 'chat-approval', requestId: 'r1', request: { method: 'approval' } })} />)
  await userEvent.click(screen.getByRole('button', { name: 'Once' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('The request is no longer active')
  expect(screen.getByRole('button', { name: 'Once' })).toBeEnabled()
})

test('review has no close button', () => {
  setup()
  render(<InlineAnswer item={item({ kind: 'approval', taskId: 't' })} />)
  expect(screen.queryByRole('button', { name: 'Close without answering' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument()
})

test('blocked answer goes to inboxAnswerBlocked on Enter', async () => {
  const api = setup()
  render(<InlineAnswer compact item={item({ kind: 'blocked', blockKind: 'capability', taskId: 't', board: 'main' })} />)
  await userEvent.type(screen.getByRole('textbox', { name: 'Reply and continue' }), 'yes{Enter}')
  await waitFor(() => expect(api.inboxAnswerBlocked).toHaveBeenCalledWith('k1', 'yes'))
})

test('blocked answer in the detail is a multi-line box sent with Send and continue', async () => {
  const api = setup()
  render(<InlineAnswer item={item({ kind: 'blocked', blockKind: 'capability', taskId: 't', board: 'main' })} />)
  await userEvent.type(screen.getByRole('textbox', { name: 'Reply and continue' }), 'a{Shift>}{Enter}{/Shift}b')
  await userEvent.click(screen.getByRole('button', { name: 'Send and continue' }))
  await waitFor(() => expect(api.inboxAnswerBlocked).toHaveBeenCalledWith('k1', 'a\nb'))
})

test('blocked answer: Enter sends, the round send button has no text and Deny stays separate', async () => {
  const api = setup()
  render(<InlineAnswer item={item({ kind: 'blocked', blockKind: 'capability', taskId: 't', board: 'main' })} />)
  const send = screen.getByRole('button', { name: 'Send and continue' })
  expect(send).toHaveClass('ia-send')
  expect(send).toHaveTextContent('')
  expect(send).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Reject' })).not.toBe(send)
  await userEvent.type(screen.getByRole('textbox', { name: 'Reply and continue' }), 'fine{Enter}')
  await waitFor(() => expect(api.inboxAnswerBlocked).toHaveBeenCalledWith('k1', 'fine'))
})

test('a failed cron job without a task offers Done', async () => {
  const api = setup()
  render(<InlineAnswer item={item({ kind: 'failed', jobId: 'j', runId: 'r', who: 'cron' })} />)
  await userEvent.click(screen.getByRole('button', { name: 'Done' }))
  await waitFor(() => expect(api.markRead).toHaveBeenCalledWith('k1'))
})

const askItem = (options: { label: string; recommended?: boolean }[]) =>
  item({ kind: 'ask', ask: { askId: 'a', question: 'Q?', expectsAnswer: true, profile: 'p', options } })
const clarifyItem = (options: { label: string; recommended?: boolean }[]) =>
  item({ kind: 'chat-approval', requestId: 'r', request: { method: 'clarify', questions: [{ id: 'q', question: 'Q?', options }] } } as Partial<InboxItem>)

test('option card: Recommended chip, digit hints, digit keys pick outside text fields only', async () => {
  setup()
  render(<InlineAnswer item={clarifyItem([{ label: 'X', recommended: true }, { label: 'Y' }])} />)
  expect(screen.getByText('Recommended')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: /^X/ })).toHaveAttribute('aria-pressed', 'false')
  await userEvent.keyboard('2')
  expect(screen.getByRole('button', { name: /^Y/ })).toHaveAttribute('aria-pressed', 'true')
  await userEvent.click(screen.getByRole('textbox', { name: /^Your own answer/ }))
  await userEvent.keyboard('1')
  expect(screen.getByRole('button', { name: /^X/ })).toHaveAttribute('aria-pressed', 'false')
})

test('digit keys do nothing once the card is unmounted or with a modifier', async () => {
  setup()
  const { unmount } = render(<InlineAnswer item={clarifyItem([{ label: 'X' }])} />)
  await userEvent.keyboard('{Control>}1{/Control}')
  expect(screen.getByRole('button', { name: /^X/ })).toHaveAttribute('aria-pressed', 'false')
  unmount()
  await userEvent.keyboard('1')
})

test('a question in the detail: only closing it, the rest is on its card', () => {
  setup()
  render(<InlineAnswer item={askItem([{ label: 'X' }])} />)
  expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Close without answering'])
  expect(screen.queryByRole('textbox')).toBeNull()
})

test('a question in the small window: the options decide, Open leads to the conversation', async () => {
  const answer = vi.fn(async () => {})
  const onOpen = vi.fn()
  setup({ inboxAnswerAsk: answer })
  render(<InlineAnswer compact item={askItem([{ label: 'X' }, { label: 'Y', recommended: true }])} onOpen={onOpen} />)
  expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Y (recommended)', 'X', 'Open', 'Close without answering'])
  expect(screen.queryByRole('textbox')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Open' }))
  expect(onOpen).toHaveBeenCalledTimes(1)
  await userEvent.click(screen.getByRole('button', { name: 'X' }))
  expect(answer).toHaveBeenCalledWith('k1', 'X', 'a')
})

test('a blocked question in the small window has only Open', () => {
  setup()
  render(<InlineAnswer compact item={item({ kind: 'blocked', taskId: 't', board: 'main' })} />)
  expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Open', 'Close without answering'])
})

test('a missed run: run here once, or move the job here; nothing else to do', async () => {
  const api = setup({ inboxRunHere: vi.fn(async () => {}), inboxMoveHere: vi.fn(async () => {}) })
  const onDone = vi.fn()
  const missed = item({ key: 'cron-missed:kuto/m1', kind: 'cronMissed', who: 'cron', cronMissed: { profile: 'kuto', uid: 'm1', due: 1_000, home: 'mac' } })
  const { unmount } = render(<InlineAnswer item={missed} onDone={onDone} />)
  expect(screen.queryByRole('button', { name: 'Done' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Run here once' }))
  expect(api.inboxRunHere).toHaveBeenCalledWith('cron-missed:kuto/m1')
  await waitFor(() => expect(onDone).toHaveBeenCalledWith('Started here.'))
  unmount()
  render(<InlineAnswer item={missed} onDone={onDone} />)
  await userEvent.click(screen.getByRole('button', { name: 'Move here' }))
  expect(api.inboxMoveHere).toHaveBeenCalledWith('cron-missed:kuto/m1')
  await waitFor(() => expect(onDone).toHaveBeenCalledWith('Moving here: it runs on this machine from now on.'))
})
