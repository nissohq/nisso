import { act, fireEvent, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { encodeError } from '../../../shared/i18n/errors'
import { openProjectDialog } from '../../projects/ProjectDialog'
import { useProjectMenu } from '../../projects/conversationProject'
import { project, proposal, settle } from '../../projects/testApi'
import { at, phone, SHOP } from './testPhone'

const sheet = (name: string) => screen.findByRole('dialog', { name })
const field = (name: string) => screen.getByRole('textbox', { name })
const button = (name: string) => screen.getByRole('button', { name })

test('a new project: name, color and description, and then its page', async () => {
  const { api } = await phone('#/more/projects')
  await userEvent.click(button('New project'))
  const el = within(await sheet('New project'))
  expect(el.getAllByRole('radio')).toHaveLength(7)
  expect(el.queryByRole('combobox')).toBeNull()
  expect(el.queryByRole('textbox', { name: 'Documents folder' })).toBeNull()
  expect(el.getByText(/on the computer/)).toBeInTheDocument()
  expect(button('Create')).toBeDisabled()
  await userEvent.type(field('Name'), 'Shop two')
  await userEvent.click(screen.getByRole('radio', { name: 'Green' }))
  await userEvent.type(field('Description'), 'What it is')
  await userEvent.click(button('Create'))
  expect(api.projectCreate).toHaveBeenCalledWith({ name: 'Shop two', color: '#2f7d4f', description: 'What it is', board: null })
  await at('#/more/projects/p_4')
  expect(screen.queryByRole('dialog')).toBeNull()
  // The sheet is no step on the way back.
  act(() => window.history.back())
  await at('#/more/projects')
  expect(screen.queryByRole('dialog')).toBeNull()
})

test('editing leaves the folder and the board alone', async () => {
  const { api } = await phone('#/more/projects/p_1')
  await userEvent.click(button('More'))
  await userEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
  await sheet('Edit project')
  await userEvent.type(field('Name'), ' 2')
  await userEvent.click(button('Save'))
  expect(api.projectUpdate).toHaveBeenCalledWith('p_1', { name: 'Webshop 2' })
  expect(await screen.findByRole('heading', { level: 1, name: 'Webshop 2' })).toBeInTheDocument()
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(window.location.hash).toBe('#/more/projects/p_1')
})

test('back closes it without making anything', async () => {
  const { api } = await phone('#/more/projects')
  fireEvent.click(button('New project'))
  await sheet('New project')
  act(() => window.history.back())
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(window.location.hash).toBe('#/more/projects')
  expect(api.projectCreate).not.toHaveBeenCalled()
})

test('a double press on its arrow is one step back', async () => {
  await phone('#/more')
  fireEvent.click(button('Projects'))
  fireEvent.click(await screen.findByRole('button', { name: 'New project' }))
  await sheet('New project')
  fireEvent.click(button('Close'))
  fireEvent.click(button('Close'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  await act(() => new Promise((r) => setTimeout(r, 30)))
  expect(window.location.hash).toBe('#/more/projects')
})

test('one that was left while it was saving takes nobody anywhere', async () => {
  const { api } = await phone('#/more/projects')
  let done: (p: typeof SHOP) => void = () => {}
  api.projectCreate.mockImplementationOnce(() => new Promise((r) => (done = r)))
  fireEvent.click(button('New project'))
  await sheet('New project')
  await userEvent.type(field('Name'), 'Shop{Enter}')
  act(() => window.history.back())
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  await act(async () => done({ ...SHOP, id: 'p_9' }))
  await act(() => new Promise((r) => setTimeout(r, 30)))
  expect(window.location.hash).toBe('#/more/projects')
})

test('a conversation is moved into the new project also when the sheet was left while it was saving', async () => {
  const { api } = await phone('#/more')
  const { result } = renderHook(() => useProjectMenu(() => {}))
  let done: (p: typeof SHOP) => void = () => {}
  api.projectCreate.mockImplementationOnce(() => new Promise((r) => (done = r)))
  await act(async () => result.current({ id: 's1', profile: 'neo' }).find((x) => x.id === 'project-new')!.onSelect!())
  await sheet('New project')
  await userEvent.type(field('Name'), 'Shop{Enter}')
  act(() => window.history.back())
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(api.projectLink).not.toHaveBeenCalled()
  await act(async () => done({ ...SHOP, id: 'p_9' }))
  expect(api.projectLink).toHaveBeenCalledWith({ kind: 'session', key: 'neo/s1' }, 'p_9')
})

test('a failure after the sheet was left is still said', async () => {
  const { api } = await phone('#/more/projects')
  let fail: (e: Error) => void = () => {}
  api.projectCreate.mockImplementationOnce(() => new Promise((_, r) => (fail = r)))
  fireEvent.click(button('New project'))
  await sheet('New project')
  await userEvent.type(field('Name'), 'Shop{Enter}')
  act(() => window.history.back())
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  await act(async () => fail(new Error(encodeError('mobile.macOffline'))))
  expect(await screen.findByText(/The Mac is not reachable/)).toBeInTheDocument()
})

describe('leaving with something typed', () => {
  const asked = () => screen.findByRole('alertdialog', { name: 'Discard your changes?' })
  const tick = () => act(() => new Promise((r) => setTimeout(r, 40)))
  async function typed() {
    const p = await phone('#/more')
    fireEvent.click(button('Projects'))
    fireEvent.click(await screen.findByRole('button', { name: 'New project' }))
    await sheet('New project')
    await userEvent.type(field('Name'), 'Shop')
    return p
  }

  test.each([
    ['the back gesture', () => act(() => window.history.back())],
    ['the arrow', () => fireEvent.click(button('Close'))],
    ['Escape', () => fireEvent.keyDown(field('Name'), { key: 'Escape' })]
  ])('%s asks first; what was typed stays, or goes', async (_name, leave) => {
    await typed()
    leave()
    await asked()
    await userEvent.click(button('Keep editing'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(field('Name')).toHaveValue('Shop')
    leave()
    await asked()
    await userEvent.click(button('Discard'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await tick()
    expect(window.location.hash).toBe('#/more/projects')
    act(() => window.history.back())
    await at('#/more')
  })

  test('another tab waits for the answer, and is then opened', async () => {
    await typed()
    act(() => void (window.location.hash = '#/inbox'))
    await asked()
    await tick()
    expect(window.location.hash).toBe('#/more/projects')
    await userEvent.click(button('Keep editing'))
    expect(field('Name')).toHaveValue('Shop')
    act(() => void (window.location.hash = '#/inbox'))
    await asked()
    await tick()
    await userEvent.click(button('Discard'))
    await at('#/inbox')
    expect(screen.queryByRole('dialog')).toBeNull()
    act(() => window.history.back())
    await at('#/more/projects')
  })

  test('what was saved is not asked about', async () => {
    await typed()
    await userEvent.click(button('Create'))
    await at('#/more/projects/p_4')
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  test('with the feature switched off elsewhere the sheet stays until it is left', async () => {
    const { push } = await typed()
    await push({ enabled: false })
    await tick()
    expect(field('Name')).toHaveValue('Shop')
    fireEvent.click(button('Close'))
    await asked()
    await userEvent.click(button('Discard'))
    await at('#/more')
  })
})

describe('a proposal', () => {
  const waiting = proposal('pp_1', 'Wholesale', { description: 'Shops.', items: [{ kind: 'task', key: 'main/t_1' }], titles: { 'main/t_1': 'Call them' } })
  async function open() {
    const p = await phone('#/more/projects', { proposals: [waiting] })
    await act(async () => openProjectDialog({ proposal: waiting }))
    await sheet('New project')
    return p
  }

  test('shows what would go in, and only a press on the button creates it', async () => {
    const { api } = await open()
    expect(screen.getByText('Call them')).toBeInTheDocument()
    // Too early: the press was meant for what was there before.
    fireEvent.click(button('Create'))
    await userEvent.type(field('Name'), ' 2{Enter}')
    expect(api.projectDecide).not.toHaveBeenCalled()
    settle()
    fireEvent.click(button('Create'), { detail: 2 })
    expect(api.projectDecide).not.toHaveBeenCalled()
    fireEvent.click(button('Create'))
    await waitFor(() => expect(api.projectDecide).toHaveBeenCalledWith('pp_1', { create: true, input: { name: 'Wholesale 2', color: '#8a5a00', description: 'Shops.', board: null }, seen: undefined }))
    expect(api.projectCreate).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  test('a refusal is shown and what was written stays', async () => {
    const { api } = await open()
    api.projectDecide.mockRejectedValueOnce(new Error(encodeError('mobile.macOffline')))
    settle()
    fireEvent.click(button('Create'))
    expect(await screen.findByRole('alert')).toHaveTextContent('The Mac is not reachable')
    expect(field('Name')).toHaveValue('Wholesale')
  })

  /** Creates it with another name; the answer is lost. `made`: what the state then has. */
  async function lostAnswer(made: string) {
    const { api, push } = await open()
    await userEvent.type(field('Name'), ' 2')
    api.projectDecide.mockImplementationOnce(async () => {
      throw new Error('timeout')
    })
    settle()
    fireEvent.click(button('Create'))
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    await push({
      proposals: [{ ...waiting, status: 'created', projectId: 'p_9' }],
      projects: [project('p_9', made, { color: waiting.color, description: waiting.description })]
    })
    await act(() => new Promise((r) => setTimeout(r, 40)))
  }

  test('closes without a question when its project was made though the answer got lost', async () => {
    await lostAnswer('Wholesale 2')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  test('a question that was open when the sheet closed by itself does not silence the next one', async () => {
    const { api, push } = await open()
    await userEvent.type(field('Name'), ' 2')
    api.projectDecide.mockImplementationOnce(async () => {
      throw new Error('timeout')
    })
    settle()
    fireEvent.click(button('Create'))
    await screen.findByRole('alert')
    act(() => window.history.back())
    await screen.findByRole('alertdialog')
    await push({
      proposals: [{ ...waiting, status: 'created', projectId: 'p_9' }],
      projects: [project('p_9', 'Wholesale 2', { color: waiting.color, description: waiting.description })]
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(button('New project'))
    await sheet('New project')
    await userEvent.type(field('Name'), 'x')
    act(() => window.history.back())
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument()
  })

  test('keeps the edits when another device decided', async () => {
    await lostAnswer('Wholesale')
    expect(screen.getByRole('dialog', { name: 'New project' })).toBeInTheDocument()
    expect(field('Name')).toHaveValue('Wholesale 2')
  })
})
