import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ChatView } from './ChatView'
import { mockChatApi } from './testApi'

async function mount(over: Record<string, unknown> = {}) {
  const m = mockChatApi()
  Object.assign(m.api, over)
  render(<ChatView storedId="s1" profile="default" />)
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalled())
  await screen.findByRole('button', { name: 'Attach a file' })
  return { ...m, chatUpload: m.api.chatUpload as unknown as ReturnType<typeof vi.fn> }
}

const pick = (name = 'notes.txt') => {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  return userEvent.upload(input, new File(['abc'], name, { type: 'text/plain' }))
}

test('adding a file uploads it and shows a removable chip', async () => {
  const { chatUpload } = await mount()
  await pick()
  await waitFor(() => expect(chatUpload).toHaveBeenCalledTimes(1))
  expect(chatUpload.mock.calls[0][1]).toBe('notes.txt')
  expect(chatUpload.mock.calls[0][2]).toBe('default')
  const chip = await screen.findByText('notes.txt')
  expect(chip).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Remove notes.txt' }))
  expect(screen.queryByText('notes.txt')).toBeNull()
})

test('send includes the uploaded attachment path, then clears the chips', async () => {
  const { api, emit } = await mount()
  await pick()
  await screen.findByText('notes.txt')
  await waitFor(() => expect(screen.getByRole('button', { name: 'Remove notes.txt' })).toBeEnabled())
  await userEvent.type(screen.getByRole('textbox'), 'Look at it{Enter}')
  await waitFor(() => expect(api.chatSubmit).toHaveBeenCalledWith('s1', 'Look at it', ['/h/uploads/web-1-notes.txt']))
  await waitFor(() => expect(screen.queryByText('notes.txt')).toBeNull())
  // the sent message shows the attached file as a chip in its bubble
  expect(screen.getByRole('button', { name: 'web-1-notes.txt' }).closest('.msg-user')).not.toBeNull()
  emit('message.complete', { text: 'ok' })
  await userEvent.type(screen.getByRole('textbox'), 'One more{Enter}')
  await waitFor(() => expect(api.chatSubmit).toHaveBeenLastCalledWith('s1', 'One more'))
})

test('upload failure shows a quiet error, no throw', async () => {
  const { chatUpload } = await mount({ chatUpload: vi.fn().mockRejectedValue(new Error('[http] The engine returned an error (413).')) })
  await pick('large.bin')
  expect(await screen.findByRole('alert')).toHaveTextContent(/failed/i)
  expect(screen.queryByText('large.bin')).toBeNull()
  expect(chatUpload).toBeDefined()
})

test('can send with attachments and empty text', async () => {
  const { api } = await mount()
  await pick()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Remove notes.txt' })).toBeEnabled())
  const send = await screen.findByRole('button', { name: 'Send' })
  await waitFor(() => expect(send).toBeEnabled())
  await userEvent.click(send)
  await waitFor(() => expect(api.chatSubmit).toHaveBeenCalledWith('s1', '', ['/h/uploads/web-1-notes.txt']))
  await waitFor(() => expect(screen.queryByText('notes.txt')).toBeNull())
})

test('can send with attachments and empty text via Enter', async () => {
  const { api } = await mount()
  await pick()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Remove notes.txt' })).toBeEnabled())
  await userEvent.type(screen.getByRole('textbox'), '{Enter}')
  await waitFor(() => expect(api.chatSubmit).toHaveBeenCalledWith('s1', '', ['/h/uploads/web-1-notes.txt']))
})

test('send is blocked while a chip is still uploading, and the chip stays', async () => {
  const { api } = await mount({ chatUpload: vi.fn(() => new Promise(() => {})) })
  await pick()
  await screen.findByText('notes.txt')
  await userEvent.type(screen.getByRole('textbox'), 'Look at it')
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  await userEvent.type(screen.getByRole('textbox'), '{Enter}')
  expect(api.chatSubmit).not.toHaveBeenCalled()
  expect(screen.getByText('notes.txt')).toBeInTheDocument()
})

test('chips are not cleared when the send is not accepted', async () => {
  const { api } = await mount({ chatSubmit: vi.fn().mockRejectedValue(new Error('x')) })
  await pick()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Remove notes.txt' })).toBeEnabled())
  await userEvent.type(screen.getByRole('textbox'), 'Look at it{Enter}')
  await waitFor(() => expect(api.chatSubmit).toHaveBeenCalled())
  await new Promise((r) => setTimeout(r, 20))
  expect(screen.getByText('notes.txt')).toBeInTheDocument()
})

test('Enter with a ready attachment and empty text does not send while a turn is running', async () => {
  const { api } = await mount()
  await userEvent.type(screen.getByRole('textbox'), 'First{Enter}')
  await waitFor(() => expect(api.chatSubmit).toHaveBeenCalledTimes(1)) // running until message.complete
  await pick()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Remove notes.txt' })).toBeEnabled())
  await userEvent.type(screen.getByRole('textbox'), '{Enter}')
  await new Promise((r) => setTimeout(r, 20))
  expect(api.chatSubmit).toHaveBeenCalledTimes(1)
  expect(screen.getByText('notes.txt')).toBeInTheDocument()
})
