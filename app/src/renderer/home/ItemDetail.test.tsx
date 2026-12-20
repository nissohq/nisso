import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { InboxItem } from '../../shared/inbox'
import type { NissoApi } from '../../shared/ipc'
import { ItemDetail } from './ItemDetail'
import { I18nProvider } from '../i18n/I18nProvider'
import { BUTTON_REPLY, LEGACY_BUTTON_REPLY } from '../../shared/inbox'
import { createI18n } from '../../shared/i18n'
import { setErrorTranslator } from '../../shared/i18n/errors'
import { SIGNAL_FENCE } from '../../shared/signals'

vi.mock('../chat/ChatView', () => ({
  ChatView: (p: { storedId: string | null; profile: string }) => <div data-testid="chatview" data-sid={p.storedId ?? ''} data-profile={p.profile} />
}))

const base: InboxItem = {
  key: 'kanban:main:t1', kind: 'approval', title: 'Report', who: 'alfa', board: 'main', taskId: 't1', at: 1_700_000_000
}

function mock(extra: Partial<Record<keyof NissoApi, unknown>> = {}) {
  const api = {
    taskDetail: vi.fn(async () => ({
      task: { id: 't1', title: 'Report', status: 'review', latest_summary: 'Summary **bold** [link](https://example.com)' },
      comments: [{ id: 1, task_id: 't1', author: 'bot', body: 'Comment', created_at: 1_700_000_000 }],
      attachments: [{ id: 9, task_id: 't1', filename: 'picture.png', content_type: 'image/png', size: 3 }]
    })),
    attachmentDataUrl: vi.fn(async () => 'data:image/png;base64,YWJj'),
    openExternal: vi.fn(async () => {}),
    approve: vi.fn(async () => {}),
    inboxReject: vi.fn(async () => {}),
    requestChanges: vi.fn(async () => {}),
    inboxAnswerBlocked: vi.fn(async () => {}),
    inboxRestartStuck: vi.fn(async () => {}),
    inboxSnooze: vi.fn(async () => {}),
    markRead: vi.fn(async () => {}),
    inbox: vi.fn(async () => [base]),
    inboxTalk: vi.fn(async () => null),
    ...extra
  } as unknown as NissoApi
  window.nisso = api
  return api
}

test('approval item shows Approve and Needs a fix; cron item shows only Done', async () => {
  mock()
  const { unmount } = render(<ItemDetail item={base} onClose={() => {}} />)
  expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Needs changes' })).toBeInTheDocument()
  expect(await screen.findByText('Comment')).toBeInTheDocument()
  expect(await screen.findByRole('img', { name: 'picture.png' })).toHaveAttribute('src', 'data:image/png;base64,YWJj')
  unmount()
  render(<ItemDetail item={{ ...base, key: 'cron:j:r', kind: 'cron', title: 'Daily', who: 'cron', board: undefined, taskId: undefined, summary: 'Finished' }} onClose={() => {}} />)
  expect(await screen.findByRole('button', { name: 'Done' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'I have read it' })).toBeNull()
  expect(screen.getByText('Finished')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Needs changes' })).toBeNull()
})

test('approval item shows Approve, Needs a fix, Deny, Snooze and no Hide', async () => {
  mock()
  render(<ItemDetail item={base} onClose={() => {}} />)
  expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Needs changes' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Reject' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Snooze' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Hide|Mark as read/ })).toBeNull()
})

test('Needs a fix opens a multi-line box in the detail and Send sends requestChanges', async () => {
  const api = mock()
  render(<ItemDetail item={base} onClose={() => {}} />)
  await userEvent.click(await screen.findByRole('button', { name: 'Needs changes' }))
  await userEvent.type(screen.getByRole('textbox', { name: 'Change request' }), 'Make{Enter}the second one clearer')
  await userEvent.click(screen.getByRole('button', { name: 'Send' }))
  await waitFor(() => expect(api.requestChanges).toHaveBeenCalledWith(base.key, 'Make\nthe second one clearer'))
})

test('approval: the optional note goes to approve and to Deny', async () => {
  const api = mock()
  const { unmount } = render(<ItemDetail item={base} onClose={() => {}} />)
  await userEvent.type(await screen.findByRole('textbox', { name: 'Note to the bot' }), 'Nice work')
  await userEvent.click(screen.getByRole('button', { name: 'Approve' }))
  await waitFor(() => expect(api.approve).toHaveBeenCalledWith(base.key, 'Nice work'))
  unmount()
  render(<ItemDetail item={base} onClose={() => {}} />)
  await userEvent.type(await screen.findByRole('textbox', { name: 'Note to the bot' }), 'Not good')
  await userEvent.click(screen.getByRole('button', { name: 'Reject' }))
  await waitFor(() => expect(api.inboxReject).toHaveBeenCalledWith(base.key, 'Not good'))
})

test('blocked item: multi-line "Send and continue" box and Deny in the detail', async () => {
  const api = mock()
  const blocked: InboxItem = { ...base, kind: 'blocked', blockKind: 'capability' }
  const { unmount } = render(<ItemDetail item={blocked} onClose={() => {}} />)
  const box = await screen.findByRole('textbox', { name: 'Reply and continue' })
  expect(box.tagName).toBe('TEXTAREA')
  await userEvent.type(box, 'one{Shift>}{Enter}{/Shift}two')
  await userEvent.click(screen.getByRole('button', { name: 'Send and continue' }))
  await waitFor(() => expect(api.inboxAnswerBlocked).toHaveBeenCalledWith(blocked.key, 'one\ntwo'))
  unmount()
  render(<ItemDetail item={blocked} onClose={() => {}} />)
  await userEvent.click(await screen.findByRole('button', { name: 'Reject' }))
  await waitFor(() => expect(api.inboxReject).toHaveBeenCalledWith(blocked.key, ''))
})

test('an escalated cron failure can be talked over with its bot', async () => {
  mock()
  const f: InboxItem = { key: 'cron:j:r', kind: 'failed', title: 'Daily', who: 'cron', jobId: 'j', runId: 'r', cronProfile: 'alfa', escalated: true, at: 1_700_000_000 }
  render(<ItemDetail item={f} onClose={() => {}} />)
  expect(await screen.findByRole('button', { name: 'Done' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Discuss' })).toBeInTheDocument()
})

test('ItemDetail shows the stuck diagnosis', async () => {
  mock()
  const stuck: InboxItem = {
    key: 'stuck:main:t1', kind: 'stuck', title: 'Got stuck', who: 'alfa', board: 'main', taskId: 't1', at: 1_700_000_000,
    stuck: { kind: 'stale_running', severity: 'error', detail: 'No sign of life for 2 hours', status: 'running', more: 2 }
  }
  render(<ItemDetail item={stuck} onClose={() => {}} />)
  expect(await screen.findByText('Stuck run: no heartbeat')).toBeInTheDocument()
  expect(screen.getByText('No sign of life for 2 hours')).toBeInTheDocument()
  expect(screen.getByText('+2 more signals')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Restart' })).toBeInTheDocument()
})

test('no breadcrumb line that only repeats the bot name', async () => {
  mock()
  const { container, unmount } = render(<ItemDetail item={base} onClose={() => {}} />)
  await screen.findByRole('button', { name: 'Approve' })
  expect(container.querySelector('.th-source')).toBeNull()
  unmount()
})

test('a failed cron job reads Reported an error and can be marked Done', async () => {
  const api = mock()
  const f: InboxItem = { key: 'cron:j:r', kind: 'failed', title: 'Daily', who: 'cron', jobId: 'j', runId: 'r', at: 1_700_000_000 }
  render(<ItemDetail item={f} onClose={() => {}} />)
  expect(await screen.findByText('Reported a failure')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Done' }))
  await waitFor(() => expect(api.markRead).toHaveBeenCalledWith('cron:j:r'))
})

test('rejection shows an inline error and keeps the item (buttons re-enabled)', async () => {
  mock({ approve: vi.fn(async () => { throw new Error('Engine error (409)') }) })
  const onClose = vi.fn()
  render(<ItemDetail item={base} onClose={onClose} />)
  await userEvent.click(await screen.findByRole('button', { name: 'Approve' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Engine error (409)')
  expect(onClose).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled()
})

test('buttons are disabled while a call is pending', async () => {
  let release: () => void = () => {}
  const approve = vi.fn(() => new Promise<void>((r) => { release = r }))
  mock({ approve })
  render(<ItemDetail item={base} onClose={() => {}} />)
  const btn = await screen.findByRole('button', { name: 'Approve' })
  await userEvent.click(btn)
  expect(btn).toBeDisabled()
  await userEvent.click(btn)
  expect(approve).toHaveBeenCalledTimes(1)
  release()
})

test('markdown links open through openExternal', async () => {
  const api = mock()
  render(<ItemDetail item={base} onClose={() => {}} />)
  await userEvent.click(await screen.findByRole('link', { name: 'link' }))
  expect(api.openExternal).toHaveBeenCalledWith('https://example.com')
})

test('task mode: actions only when status is review, acting on the matching inbox item', async () => {
  const api = mock()
  render(<ItemDetail task={{ board: 'main', taskId: 't1' }} onClose={() => {}} />)
  await userEvent.click(await screen.findByRole('button', { name: 'Approve' }))
  expect(api.approve).toHaveBeenCalledWith('kanban:main:t1', undefined)
})

test('task mode: no action buttons when status is not review', async () => {
  mock({
    taskDetail: vi.fn(async () => ({ task: { id: 't1', title: 'Report', status: 'done' }, comments: [], attachments: [] }))
  })
  render(<ItemDetail task={{ board: 'main', taskId: 't1' }} onClose={() => {}} />)
  expect(await screen.findByText('Report')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull()
})

test('task mode shows Unavailable. when taskDetail rejects', async () => {
  mock({ taskDetail: vi.fn(async () => { throw new Error('x') }) })
  render(<ItemDetail task={{ board: 'main', taskId: 't1' }} onClose={() => {}} />)
  expect(await screen.findByText('Unavailable.')).toBeInTheDocument()
})

test('cron detail shows a neutral clock avatar and Scheduled job as the sender', async () => {
  mock()
  const at = Math.floor(Date.now() / 1000) - 120
  render(<ItemDetail item={{ ...base, key: 'cron:j:r', kind: 'cron', title: 'Daily', who: 'cron', board: undefined, taskId: undefined, jobId: 'j', runId: 'r', at }} onClose={() => {}} />)
  const name = await screen.findByText('Scheduled job', { selector: '.th-name' })
  expect(name.parentElement).toHaveTextContent('Scheduled result')
  expect(name.textContent).not.toMatch(/cron/i)
  expect(document.querySelector('.th-av-sys')).not.toBeNull()
})

test('a failed cron run offers only Done (no kanban task to send back)', async () => {
  mock()
  render(<ItemDetail item={{ ...base, key: 'cron:j:r', kind: 'failed', title: 'Daily', who: 'cron', board: undefined, taskId: undefined, jobId: 'j', runId: 'r', summary: 'boom' }} onClose={() => {}} />)
  expect(await screen.findByRole('button', { name: 'Done' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Retry with instructions' })).toBeNull()
  expect(screen.getAllByText('Scheduled job').length).toBeGreaterThan(0)
})

test('task mode reports the loaded title through onTitle', async () => {
  mock()
  const onTitle = vi.fn()
  render(<ItemDetail task={{ board: 'main', taskId: 't1' }} onClose={() => {}} onTitle={onTitle} />)
  await screen.findByText('Report')
  await waitFor(() => expect(onTitle).toHaveBeenCalledWith('Report'))
})

test('clicking an image attachment opens it as an image tab in the pane', async () => {
  mock()
  const { PaneHostProvider } = await import('../shell/PaneHost')
  const open = vi.fn()
  render(
    <PaneHostProvider value={{ openItem: vi.fn(), openTask: vi.fn(), open, close: vi.fn(), selectedKey: null }}>
      <ItemDetail item={base} onClose={() => {}} />
    </PaneHostProvider>
  )
  await userEvent.click(await screen.findByRole('button', { name: 'picture.png' }))
  expect(open).toHaveBeenCalledWith({ kind: 'image', title: 'picture.png', dataUrl: 'data:image/png;base64,YWJj' }, { newColumn: false })
})

test('blocked item with a signal shows a readable line and hides the raw block', async () => {
  const raw = 'Kell a key\n```' + SIGNAL_FENCE + '\n{"type":"vault-key","origin":"https://analytics.google.com","reason":"SEO-for the report"}\n```'
  mock({
    taskDetail: vi.fn(async () => ({
      task: { id: 't1', title: 'Report', status: 'blocked' },
      comments: [], attachments: [],
      events: [{ kind: 'blocked', payload: { reason: raw } }]
    }))
  })
  const blocked: InboxItem = { ...base, kind: 'blocked', summary: raw, signal: { type: 'vault-key', origin: 'https://analytics.google.com', reason: 'SEO-for the report' } }
  render(<ItemDetail item={blocked} onClose={() => {}} />)
  expect(await screen.findByText('Missing key: https://analytics.google.com – SEO-for the report')).toBeInTheDocument()
  expect(screen.queryByText(new RegExp(SIGNAL_FENCE))).toBeNull()
})

test('an old-shape signal object on the item (tipus/miert) still renders the signal line and the Vault button', async () => {
  mock({ taskDetail: vi.fn(async () => ({ task: { id: 't1', title: 'Report', status: 'blocked' }, comments: [], attachments: [], events: [{ kind: 'blocked', payload: { reason: 'Kell a key' } }] })) })
  const old = { tipus: 'vault-key', origin: 'https://a.hu', miert: 'for the report' } as unknown as InboxItem['signal']
  render(<ItemDetail item={{ ...base, kind: 'blocked', signal: old }} onClose={() => {}} />)
  expect(await screen.findByText('Missing key: https://a.hu – for the report')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: /Add to Vault/ })).toBeInTheDocument()
})

test('blocked vault-key item: Add to the Vault opens the prefilled dialog, adds to default + the bot, then unblocks', async () => {
  const raw = '```' + SIGNAL_FENCE + '\n{"type":"vault-key","origin":"tiktok.com","reason":"For posting"}\n```'
  const api = mock({
    taskDetail: vi.fn(async () => ({
      task: { id: 't1', title: 'Report', status: 'blocked' }, comments: [], attachments: [],
      events: [{ kind: 'blocked', payload: { reason: raw } }]
    })),
    bots: vi.fn(async () => [{ name: 'alfa', displayName: 'Alfa', state: 'idle' }]),
    vaultAdd: vi.fn(async () => {}),
    inboxUnblock: vi.fn(async () => {})
  })
  const onClose = vi.fn()
  const blocked: InboxItem = { ...base, kind: 'blocked', summary: raw, signal: { type: 'vault-key', origin: 'tiktok.com', reason: 'For posting' } }
  render(<ItemDetail item={blocked} onClose={onClose} />)
  await userEvent.click(await screen.findByRole('button', { name: 'Add to Vault' }))
  expect((screen.getByLabelText('Site') as HTMLInputElement).value).toBe('tiktok.com')
  await userEvent.type(screen.getByLabelText('User'), 'anna')
  await userEvent.type(screen.getByLabelText('Password'), 'pw')
  await userEvent.click(screen.getByLabelText('No 2FA'))
  await userEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(api.inboxUnblock).toHaveBeenCalledWith('kanban:main:t1', 'Key added: tiktok.com'))
  expect(api.vaultAdd).toHaveBeenCalledWith(expect.objectContaining({ origin: 'tiktok.com', identifier: 'anna', password: 'pw' }), ['default', 'alfa'])
  expect(await screen.findByRole('status')).toBeInTheDocument()
})

test('a blocked item with another signal has no Add to the Vault button', async () => {
  mock({ bots: vi.fn(async () => []) })
  const blocked: InboxItem = { ...base, kind: 'blocked', signal: { type: '2fa', origin: 'x.hu' } }
  render(<ItemDetail item={blocked} onClose={() => {}} />)
  await screen.findByText('Report')
  expect(screen.queryByRole('button', { name: 'Add to Vault' })).toBeNull()
})

test('approval detail: source row, bot block with sender and reason, Preview/Changes links and the History timeline', async () => {
  const api = mock({
    taskDetail: vi.fn(async () => ({
      task: { id: 't1', title: 'Report', status: 'review', latest_summary: 'Done: https://x-git-feat.vercel.app and https://github.com/a/b/pull/7' },
      comments: [],
      attachments: [],
      events: [
        { id: 1, kind: 'created', created_at: 1_700_000_000 },
        { id: 2, kind: 'heartbeat', created_at: 1_700_000_100 },
        { id: 3, kind: 'review_requested', created_at: 1_700_000_200, payload: { assignee: 'alfa' } }
      ]
    }))
  })
  render(<ItemDetail item={base} onClose={() => {}} />)
  const bot = await screen.findByRole('region', { name: 'Message from the bot' })
  expect(bot.querySelector('.th-name')).toHaveTextContent('alfa')
  expect(bot).toHaveTextContent('Waiting for your approval')
  expect(screen.queryByText('main · t1')).toBeNull()
  await userEvent.click(await screen.findByRole('button', { name: 'x-git-feat.vercel.app' }))
  expect(api.openExternal).toHaveBeenCalledWith('https://x-git-feat.vercel.app')
  expect(screen.getByRole('button', { name: 'Open pull request' })).toBeInTheDocument()
  const tl = screen.getByRole('region', { name: 'History' })
  expect(tl).toHaveTextContent('Task created')
  expect(tl).toHaveTextContent('alfa asked for approval')
  expect(tl).not.toHaveTextContent('heartbeat')
})

test('shows the previous answer above the ask', async () => {
  mock()
  render(<ItemDetail item={{ ...base, reply: { previous: 'Go with the blue', at: 1_700_000_100 } }} onClose={() => {}} />)
  expect(await screen.findByText('Your earlier reply: Go with the blue')).toBeInTheDocument()
})

test('a button reply (marker or the legacy stored Hungarian literal) is shown through the UI language', async () => {
  mock()
  const view = render(<ItemDetail item={{ ...base, reply: { previous: BUTTON_REPLY, at: 1_700_000_100 } }} onClose={() => {}} />)
  expect(await screen.findByText('Your earlier reply: (answered with a button)')).toBeInTheDocument()
  view.unmount()
  try {
    render(
      <I18nProvider lang="en">
        <ItemDetail item={{ ...base, reply: { previous: LEGACY_BUTTON_REPLY, at: 1_700_000_100 } }} onClose={() => {}} />
      </I18nProvider>
    )
    expect(await screen.findByText('Your earlier reply: (answered with a button)')).toBeInTheDocument()
  } finally {
    // Re-register the suite's English instance globally and drop the plain-helper translator.
    createI18n('en')
    setErrorTranslator(null)
  }
})

test('after requestChanges resolves, the confirmation with the bot name shows for 4 s, then closes', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    mock({ bots: vi.fn(async () => [{ name: 'alfa', displayName: 'Alfa', state: 'idle' }]) })
    const onClose = vi.fn()
    render(<ItemDetail item={base} onClose={onClose} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Needs changes' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Change request' }), 'Make it clearer')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByText('Sent – Alfa is working on it')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(4100) })
    expect(onClose).toHaveBeenCalledTimes(1)
  } finally {
    vi.useRealTimers()
  }
})

test('with onSent the parent gets the confirmation and the detail closes at once', async () => {
  mock({ bots: vi.fn(async () => [{ name: 'alfa', displayName: 'Alfa', state: 'idle' }]) })
  const onClose = vi.fn()
  const onSent = vi.fn()
  render(<ItemDetail item={base} onClose={onClose} onSent={onSent} />)
  await userEvent.click(await screen.findByRole('button', { name: 'Needs changes' }))
  await userEvent.type(screen.getByRole('textbox', { name: 'Change request' }), 'Make it clearer')
  await userEvent.click(screen.getByRole('button', { name: 'Send' }))
  await waitFor(() => expect(onSent).toHaveBeenCalledWith('Sent – Alfa is working on it'))
  expect(onClose).toHaveBeenCalled()
})

const blockedTask = vi.fn(async () => ({
  task: { id: 't1', title: 'Report', status: 'blocked' }, comments: [], attachments: [],
  events: [{ kind: 'blocked', payload: { reason: 'Which colour?' } }]
}))
const todoItems: [string, InboxItem][] = [
  ['approval', base],
  ['blocked', { ...base, kind: 'blocked', blockKind: 'capability' }],
  ['failed', { ...base, kind: 'failed' }],
  ['chat-approval', { key: 'chat:s9:r1', kind: 'chat-approval', title: 'Chat', who: 'alfa', sessionId: 's9', at: 1_700_000_000, summary: 'rm -rf' }]
]

test.each(todoItems)('%s item: Discuss opens the discussion once and embeds it', async (_kind, item) => {
  const inboxDiscussion = vi.fn(async () => ({ storedId: 'd1', profile: 'alfa' }))
  mock({ inboxDiscussion, taskDetail: blockedTask })
  render(<ItemDetail item={item} onClose={() => {}} />)
  await userEvent.click(await screen.findByRole('button', { name: 'Discuss' }))
  expect(await screen.findByTestId('chatview')).toHaveAttribute('data-sid', 'd1')
  expect(inboxDiscussion).toHaveBeenCalledTimes(1)
  expect(inboxDiscussion).toHaveBeenCalledWith(item.key)
  expect(screen.queryByRole('button', { name: 'Discuss' })).toBeNull()
})

test('done and cron items have no Discuss', async () => {
  mock({ taskDetail: vi.fn(async () => ({ task: { id: 't1', title: 'Report', status: 'done' }, comments: [], attachments: [] })) })
  const { unmount } = render(<ItemDetail item={{ ...base, kind: 'done' }} onClose={() => {}} />)
  expect(await screen.findByRole('button', { name: 'Done' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Discuss' })).toBeNull()
  unmount()
  render(<ItemDetail item={{ ...base, key: 'cron:j:r', kind: 'cron', who: 'cron', board: undefined, taskId: undefined, summary: 'Finished' }} onClose={() => {}} />)
  expect(await screen.findByRole('button', { name: 'Done' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Discuss' })).toBeNull()
})

test('chat-approval: Discuss replaces Session open', async () => {
  mock()
  render(<ItemDetail item={todoItems[3][1]} onClose={() => {}} />)
  expect(await screen.findByRole('button', { name: 'Discuss' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Open the (session|conversation)/i })).toBeNull()
})

test('the quick buttons stay and work while the discussion is open', async () => {
  const api = mock({ inboxDiscussion: vi.fn(async () => ({ storedId: 'd1', profile: 'alfa' })) })
  render(<ItemDetail item={base} onClose={() => {}} />)
  await userEvent.click(await screen.findByRole('button', { name: 'Discuss' }))
  await screen.findByTestId('chatview')
  await userEvent.click(screen.getByRole('button', { name: 'Approve' }))
  expect(api.approve).toHaveBeenCalledWith(base.key, undefined)
})

test('blocked item: the reply box and the quick buttons keep working next to Discuss', async () => {
  const api = mock({ taskDetail: blockedTask })
  render(<ItemDetail item={{ ...base, kind: 'blocked', blockKind: 'capability' }} onClose={() => {}} />)
  expect(await screen.findByRole('button', { name: 'Discuss' })).toBeInTheDocument()
  await userEvent.type(screen.getByRole('textbox', { name: 'Reply and continue' }), 'Blue')
  await userEvent.click(screen.getByRole('button', { name: 'Send and continue' }))
  await waitFor(() => expect(api.inboxAnswerBlocked).toHaveBeenCalledWith(base.key, 'Blue'))
})

test('a task reads as a conversation: brief, comments and hand-offs in order; the timeline stays under Details', async () => {
  mock({
    taskDetail: vi.fn(async () => ({
      task: { id: 't1', title: 'Report', status: 'review', assignee: 'alfa', created_by: 'default', created_at: 1_700_000_000, body: 'Write the report.' },
      comments: [{ id: 1, task_id: 't1', author: 'default', body: 'Read only!', created_at: 1_700_000_010 }],
      runs: [{ id: 2, profile: 'alfa', outcome: 'review_requested', summary: 'Done: ~/Documents/r.md', started_at: 1_700_000_020, ended_at: 1_700_000_030 }],
      events: [{ id: 3, kind: 'review_requested', created_at: 1_700_000_030, payload: {} }],
      attachments: []
    })),
    bots: vi.fn(async () => [{ name: 'default', displayName: 'Nisso', state: 'idle' }, { name: 'alfa', displayName: 'Alfa', state: 'idle' }])
  })
  const { unmount } = render(<ItemDetail item={{ ...base, createdBy: 'default' }} header={<div />} onClose={() => {}} />)
  const thread = await screen.findByLabelText('The task conversation')
  await waitFor(() => expect(thread).toHaveTextContent('Nisso assigned the task'))
  const texts = [...thread.querySelectorAll('.th-tmsg-body')].map((e) => e.textContent)
  expect(texts).toEqual(['Write the report.', 'Read only!', 'Done: ~/Documents/r.md'])
  expect(thread).toHaveTextContent('Asked for approval')
  expect(screen.getByText('~/Documents/r.md').closest('a')).not.toBeNull()
  expect(screen.getByText(/on behalf of Nisso/)).toBeInTheDocument()
  const details = screen.getByText('Details').closest('details') as HTMLDetailsElement
  expect(details.open).toBe(false)
  expect(details).not.toHaveTextContent('Read only!')
  unmount()
  const ask: InboxItem = { ...base, key: 'ask:1', kind: 'ask', taskId: undefined, board: undefined, ask: { askId: 'a1', profile: 'alfa', question: 'Which colour should I choose?', expectsAnswer: true } }
  render(<ItemDetail item={ask} onClose={() => {}} />)
  const bot = await screen.findByRole('region', { name: 'Message from the bot' })
  expect(bot).toHaveTextContent('Asks you')
  expect(bot).toHaveTextContent('Which colour should I choose?')
})

test('conversation view: no title heading, a repeated question shows once', async () => {
  const same = 'Which version should I choose?'
  mock({
    taskDetail: vi.fn(async () => ({
      task: { id: 't1', title: 'Report', status: 'blocked', latest_summary: same },
      comments: [], attachments: [],
      events: [{ id: 1, kind: 'blocked', created_at: 1_700_000_000, payload: { reason: ` ${same} ` } }]
    }))
  })
  const blocked: InboxItem = { ...base, kind: 'blocked', blockKind: 'capability', summary: same }
  render(<ItemDetail item={blocked} header={<div />} onClose={() => {}} />)
  const bot = await screen.findByRole('region', { name: 'Message from the bot' })
  await waitFor(() => expect([...bot.querySelectorAll('.th-tmsg-body')].map((e) => e.textContent)).toEqual([same]))
  expect(bot.querySelectorAll('.th-text p')).toHaveLength(0)
  expect(screen.queryByRole('heading', { name: 'Report' })).toBeNull()
})

test('pane-tab view (no header) keeps the title heading', async () => {
  mock()
  render(<ItemDetail item={base} onClose={() => {}} />)
  expect(await screen.findByRole('heading', { name: 'Report' })).toBeInTheDocument()
})

test('a skill item has the same buttons as the chat card (Undo only for a creation) and Done', async () => {
  const api = mock({
    botProfiles: vi.fn(async () => [{ name: 'mira', displayName: 'Mira' }, { name: 'nim', displayName: 'Nim' }]),
    skillArchive: vi.fn(async () => {}),
    skillCopy: vi.fn(async () => ({ copied: [], exists: ['nim'] })),
    skillOpen: vi.fn(async () => {})
  })
  const skill: InboxItem = { key: 'skill:mira:seo:2027-01-15', kind: 'skill', title: 'seo', who: 'mira', at: 1_700_000_000, skill: { name: 'seo', action: 'created' } }
  const { unmount } = render(<ItemDetail item={skill} onClose={() => {}} />)
  await userEvent.click(await screen.findByRole('button', { name: 'Share with other bots' }))
  await userEvent.click(await screen.findByLabelText('Nim'))
  await userEvent.click(screen.getByRole('button', { name: 'Copy' }))
  expect(await screen.findByRole('button', { name: 'Overwrite' })).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Open' }))
  expect(api.skillOpen).toHaveBeenCalledWith('mira', 'seo')
  await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
  expect(api.skillArchive).toHaveBeenCalledWith('mira', 'seo')
  await userEvent.click(screen.getByRole('button', { name: 'Done' }))
  expect(api.markRead).toHaveBeenCalledWith(skill.key)
  unmount()
  render(<ItemDetail item={{ ...skill, skill: { name: 'seo', action: 'updated' } }} onClose={() => {}} />)
  expect(await screen.findByRole('button', { name: 'Open' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
})

test('a published-app info item shows Open, which opens that version in its own window', async () => {
  const api = mock({ appsOpen: vi.fn(async () => {}) })
  const item: InboxItem = { key: 'app:report:v2', kind: 'app', title: 'Report', who: 'seo', at: 1_700_000_000, summary: 'new chart', app: { slug: 'report', title: 'Report', version: 2 } }
  render(<ItemDetail item={item} onClose={() => {}} />)
  await userEvent.click(await screen.findByRole('button', { name: 'Open' }))
  expect(api.appsOpen).toHaveBeenCalledWith('report', 2)
})

test('engine item shows the summary and the two actions', async () => {
  const api = mock({ engineOpenLogs: vi.fn(async () => {}), engineRestart: vi.fn(async () => {}) })
  const item: InboxItem = {
    key: 'engine:degraded', kind: 'engine', title: "The engine won't start", titleKey: 'inbox.title.engineDown', who: 'engine',
    summary: 'The serve process stopped several times in a row.', at: 1_700_000_000
  }
  render(<ItemDetail item={item} onClose={() => {}} />)
  expect(screen.getByRole('heading', { name: "The engine won't start" })).toBeInTheDocument()
  expect(screen.getByText('The serve process stopped several times in a row.')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Open log' }))
  expect(api.engineOpenLogs).toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'Restart engine' }))
  expect(api.engineRestart).toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: /Discuss/ })).toBeNull()
  expect(api.taskDetail).not.toHaveBeenCalled()
})

test('an engine item with a summaryKey shows the live translation, not the stored text', () => {
  mock({ engineOpenLogs: vi.fn(async () => {}), engineRestart: vi.fn(async () => {}) })
  const item: InboxItem = {
    key: 'engine:degraded', kind: 'engine', title: 'x', titleKey: 'inbox.title.engineDown', who: 'engine',
    summary: 'stored text', summaryKey: 'errors.engine.childDegraded', summaryParams: { name: 'serve' }, at: 1_700_000_000
  }
  render(<ItemDetail item={item} onClose={() => {}} />)
  expect(screen.getByText(/The serve process stopped several times/)).toBeInTheDocument()
  expect(screen.queryByText('stored text')).toBeNull()
})

test('the folded dispatcher item lists its tasks and can be talked over with the main bot', async () => {
  mock()
  const s: InboxItem = {
    key: 'stuck:system:stranded', kind: 'stuck', title: '2 task is not starting', who: 'default', at: 1_700_000_000,
    stuck: {
      kind: 'stranded_in_ready', severity: 'error', detail: 'These tasks have been waiting to start for a long time.', status: 'ready', more: 0,
      tasks: [
        { id: 't_1', board: 'products', title: 'Keyword pack', assignee: 'sage' },
        { id: 't_2', board: 'clients', title: 'Weekly report', assignee: null }
      ]
    }
  }
  render(<ItemDetail item={s} onClose={() => {}} />)
  expect(await screen.findByText('Keyword pack')).toBeInTheDocument()
  expect(screen.getByText('Weekly report')).toBeInTheDocument()
  expect(screen.getAllByRole('button', { name: 'Let go' })).toHaveLength(2)
  expect(screen.getByRole('button', { name: 'Discuss' })).toBeInTheDocument()
})

test("a guest's approval shows what is asked as plain text, above the buttons, and nothing of it as Markdown", () => {
  mock()
  render(<ItemDetail item={{ key: 'chat:g:r', kind: 'chat-approval', title: 'Letter', who: 'share-0123456789abcdef', sessionId: 'g', requestId: 'r', at: 1_700_000_000, summary: 'ok [good](https://x.hu)', guest: { name: 'Anna', bot: 'Kira' }, request: { method: 'approval', choices: ['once', 'deny'], asked: [{ kind: 'command', text: 'ls' }, { kind: 'reason', text: 'ok [good](https://x.hu)' }] } }} onClose={() => {}} />)
  expect(screen.getByText('ok [good](https://x.hu)')).toBeInTheDocument()
  expect(screen.queryByText('good')).toBeNull()
  const order = screen.getByText('ls').compareDocumentPosition(screen.getByRole('button', { name: 'Allow this once' }))
  expect(order & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
})

describe('a question of a bot', () => {
  const same = 'Which version should I choose?'
  const question: InboxItem = { ...base, kind: 'blocked', blockKind: 'needs_input', question: true, summary: same }
  const ask: InboxItem = {
    ...base, key: 'ask:alfa:t1', kind: 'ask', title: same, summary: same, taskId: undefined, board: undefined,
    ask: { askId: 'a1', profile: 'alfa', question: same, expectsAnswer: true, options: [{ label: 'Blue' }] }
  }
  const detail = vi.fn(async () => ({
    task: { id: 't1', title: 'Report', status: 'blocked', assignee: 'alfa', created_by: 'default', created_at: 1_700_000_000, body: 'Write the report.' },
    comments: [{ id: 1, task_id: 't1', author: 'alfa', body: 'The draft is ready.', created_at: 1_700_000_010 }],
    attachments: [],
    events: [{ id: 1, kind: 'blocked', created_at: 1_700_000_020, payload: { reason: ` ${same} ` } }]
  }))

  test('blocked: the question shows once, the rest of the task under Details; no Discuss, no reply box, no Reject', async () => {
    mock({ taskDetail: detail })
    render(<ItemDetail item={question} header={<div />} onClose={() => {}} />)
    const details = (await screen.findByText('Details')).closest('details') as HTMLDetailsElement
    expect(details.open).toBe(false)
    expect([...details.querySelectorAll('.th-tmsg-body')].map((e) => e.textContent)).toEqual(['Write the report.', 'The draft is ready.'])
    expect(screen.getAllByText(same)).toHaveLength(1)
    expect(details.contains(screen.getByText(same))).toBe(false)
    expect(screen.getByText('The task waits.')).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Reply and continue' })).toBeNull()
    for (const name of ['Discuss', 'Reject', 'Close without answering']) expect(screen.queryByRole('button', { name })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Your reply' })).toBeNull()
  })

  test('without the page header it can be closed and snoozed; the question is not its own title too', async () => {
    mock()
    render(<ItemDetail item={ask} onClose={() => {}} />)
    const dock = screen.getByRole('region', { name: 'Your reply' })
    expect(within(dock).getByRole('button', { name: 'Close without answering' })).toBeInTheDocument()
    expect(within(dock).getByRole('button', { name: 'Snooze' })).toBeInTheDocument()
    expect(screen.getAllByText(same)).toHaveLength(1)
  })

  test('a parent may keep it only once its conversation shows', async () => {
    const onDiscussingChange = vi.fn()
    let found: (r: unknown) => void = () => {}
    mock({ inboxTalk: vi.fn(() => new Promise((r) => (found = r))) })
    render(<ItemDetail item={ask} onClose={() => {}} onDiscussingChange={onDiscussingChange} />)
    expect(onDiscussingChange).toHaveBeenLastCalledWith(false)
    await act(async () => found({ storedId: 's1', profile: 'default' }))
    expect(onDiscussingChange).toHaveBeenLastCalledWith(true)
  })

  test('a decision with a button says Sent and closes', async () => {
    const api = mock({ inboxAnswerAsk: vi.fn(async () => {}) })
    const onSent = vi.fn()
    const onClose = vi.fn()
    render(<ItemDetail item={ask} onClose={onClose} onSent={onSent} />)
    await userEvent.click(screen.getByRole('button', { name: 'Blue' }))
    expect(api.inboxAnswerAsk).toHaveBeenCalledWith(ask.key, 'Blue', 'a1')
    expect(onSent).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  test('one answered earlier looks for no conversation and offers nothing', async () => {
    const api = mock()
    render(<ItemDetail item={{ ...ask, closed: { at: 1, reason: 'answered' } }} onClose={() => {}} />)
    expect(screen.getByText('You answered')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Blue' })).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(api.inboxTalk).not.toHaveBeenCalled()
  })
})

test('a missed run says when it was due and offers to run it here once or move it here', async () => {
  const api = mock({ inboxRunHere: vi.fn(async () => {}), inboxMoveHere: vi.fn(async () => {}) })
  const due = new Date(2026, 11, 19, 9, 0).getTime()
  const missed: InboxItem = {
    key: 'cron-missed:kuto/m1', kind: 'cronMissed', who: 'cron', at: 1_700_000_000,
    title: 'A run was missed: Reggeli', titleKey: 'inbox.cronMissed.title', titleParams: { job: 'Reggeli' },
    summary: 'x', summaryKey: 'inbox.cronMissed.summary', summaryParams: { bot: 'kuto', machine: 'Mac' },
    cronMissed: { profile: 'kuto', uid: 'm1', due, home: 'mac' }
  }
  render(<ItemDetail item={missed} onClose={() => {}} />)
  expect(await screen.findByText('Missed a run')).toBeInTheDocument()
  expect(screen.getByText(/runs on the other machine \(Mac\)/)).toBeInTheDocument()
  expect(screen.getByText(/It was due at .*9:00/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Done' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Run here once' }))
  await waitFor(() => expect(api.inboxRunHere).toHaveBeenCalledWith('cron-missed:kuto/m1'))
})
