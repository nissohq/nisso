import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { UploadOpts } from '../../shared/ipc'
import { encodeError } from '../../shared/i18n/errors'
import { mockChatApi, opened } from '../chat/testApi'
import { Conversation } from './Conversation'

vi.mock('./platform', async (real) => ({ ...(await real<typeof import('./platform')>()), isMobile: () => true }))

const props = { profile: 'default', resumeKey: 0, backLabel: 'Back', onBack: vi.fn(), onCreated: vi.fn(), onPickBot: vi.fn() }

test('a reconnect keeps the upload and the text, the composer asks to keep Nisso open, and leaving ends it', async () => {
  const m = mockChatApi()
  let o!: UploadOpts
  let done!: (v: { path: string; size: number }) => void
  const stopped = vi.fn()
  const chatUploadFile = vi.fn((_f: File, _p: string, opts: UploadOpts) => {
    o = opts
    o.onStop(stopped)
    return new Promise<{ path: string; size: number }>((r) => (done = r))
  })
  Object.assign(m.api, { chatUploadFile })
  const view = render(<Conversation {...props} session="s1" />)
  await screen.findByRole('button', { name: 'Attach a file' })
  await userEvent.upload(document.querySelector<HTMLInputElement>('input[type=file]')!, Object.defineProperty(new File(['x'], 'film.mov'), 'size', { value: 1e9 }))
  await userEvent.type(screen.getByRole('textbox'), 'Cut it')
  act(() => o.onProgress(0.4))
  expect(screen.getByText('Keep Nisso open until the upload is done.')).toBeInTheDocument()

  view.rerender(<Conversation {...props} session="s1" resumeKey={1} />)
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalledTimes(2))
  expect(screen.getByText('40%')).toBeInTheDocument()
  expect(screen.getByRole('textbox')).toHaveValue('Cut it')
  act(() => o.onProgress(0.6))
  expect(screen.getByText('60%')).toBeInTheDocument()
  expect(stopped).not.toHaveBeenCalled()
  expect(chatUploadFile).toHaveBeenCalledTimes(1)

  await act(async () => done({ path: '/s/film.mov', size: 1e9 }))
  expect(screen.queryByText(/Keep Nisso open/)).toBeNull()
  view.rerender(<Conversation {...props} session="s2" resumeKey={1} />)
  await waitFor(() => expect(m.api.chatForgetFile).toHaveBeenCalledExactlyOnceWith('/s/film.mov'))
  expect(screen.queryByText('film.mov')).toBeNull()
  expect(screen.getByRole('textbox')).toHaveValue('')
})

test('a new conversation that gets its id keeps the files that were picked meanwhile', async () => {
  const m = mockChatApi()
  const view = render(<Conversation {...props} session={undefined} onCreated={(id: string) => view.rerender(<Conversation {...props} session={id} />)} />)
  await screen.findByRole('button', { name: 'Attach a file' })
  let go!: () => void
  Object.assign(m.api, { chatSubmit: vi.fn(() => new Promise<void>((r) => (go = r))) })
  await userEvent.type(screen.getByRole('textbox'), 'Hello{Enter}')
  await waitFor(() => expect(m.api.chatSubmit).toHaveBeenCalled())
  await userEvent.upload(document.querySelector<HTMLInputElement>('input[type=file]')!, new File(['x'], 'a.txt'))
  await screen.findByRole('button', { name: 'Remove a.txt' })
  await act(async () => go())
  expect(screen.getByRole('button', { name: 'Remove a.txt' })).toBeInTheDocument()
  expect(m.api.chatForgetFile).not.toHaveBeenCalled()
})

const row = { id: 50, role: 'user', content: 'Cut it\n@file:/h/uploads/web-1-a.txt', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_100 } as const

test.each([
  ['shows the message', true, 's1'],
  ['does not show it', false, 's1'],
  ['shows it, a new one', true, undefined],
  ['does not show it, a new one', false, undefined]
])('the answer to Send is lost with the connection, and the conversation %s after it is back', async (_what, isIn, session) => {
  const m = mockChatApi()
  let fail!: (e: Error) => void
  Object.assign(m.api, { chatSubmit: vi.fn(() => new Promise((_, no) => (fail = no))) })
  let now = { ...props, session: session as string | undefined, resumeKey: 0 }
  const show = (patch: object) => view.rerender(<Conversation {...(now = { ...now, ...patch })} onCreated={created} />)
  const created = (id: string) => show({ session: id })
  const view = render(<Conversation {...now} onCreated={created} />)
  await screen.findByRole('button', { name: 'Attach a file' })
  await userEvent.upload(document.querySelector<HTMLInputElement>('input[type=file]')!, new File(['x'], 'a.txt'))
  await screen.findByRole('button', { name: 'Remove a.txt' })
  await userEvent.type(screen.getByRole('textbox'), 'Cut it{Enter}')
  await waitFor(() => expect(m.api.chatSubmit).toHaveBeenCalled())
  vi.mocked(m.api.chatOpen).mockImplementation(async (id: string) => opened(id, { rows: isIn ? [row] : [] }))
  show({ resumeKey: 1 })
  await act(async () => fail(new Error(encodeError('mobile.macOffline'))))
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalled())
  if (isIn) await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove a.txt' })).toBeNull())
  await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue(isIn ? '' : 'Cut it'))
  expect(screen.queryAllByRole('button', { name: 'Remove a.txt' })).toHaveLength(isIn ? 0 : 1)
  view.unmount()
  await act(async () => {})
  expect(m.api.chatForgetFile).not.toHaveBeenCalled()
})
