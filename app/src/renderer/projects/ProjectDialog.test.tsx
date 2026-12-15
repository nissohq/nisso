import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { encodeError } from '../../shared/i18n/errors'
import type { NissoApi } from '../../shared/ipc'
import { PROJECT_COLORS } from '../../shared/projects'
import { openProjectDialog, ProjectDialogHost, type ProjectDialogRequest } from './ProjectDialog'
import { ProjectPicker } from './ProjectPicker'
import { project, projectsApi } from './testApi'

async function open(request: ProjectDialogRequest = {}, init: Parameters<typeof projectsApi>[0] = {}) {
  const m = projectsApi(init)
  window.nisso = m.api as unknown as NissoApi
  render(<ProjectDialogHost />)
  await act(async () => openProjectDialog(request))
  await screen.findByRole('option', { name: /^Main/ })
  return m
}
const field = (name: string) => screen.getByRole('textbox', { name })
const save = (name = 'Create') => screen.getByRole('button', { name })

test('seven colours, and the next one is picked already', async () => {
  await open({}, { projects: [project('p_1', 'A'), project('p_2', 'B', { archived: true })] })
  const dialog = within(screen.getByRole('dialog', { name: 'New project' }))
  const colors = within(dialog.getByRole('radiogroup', { name: 'Color' })).getAllByRole('radio')
  expect(colors.map((c) => (c as HTMLInputElement).value)).toEqual([...PROJECT_COLORS])
  expect(colors.map((c) => c.getAttribute('aria-label'))).toEqual(['Blue', 'Red', 'Indigo', 'Green', 'Brown', 'Purple', 'Gray'])
  expect(colors[2]).toBeChecked()
})

test('the folder follows the name until it is edited', async () => {
  const onSaved = vi.fn()
  const { api } = await open({ onSaved }, { projects: [project('webshop', 'Webshop')] })
  expect(await screen.findByText('Nisso /')).toBeInTheDocument()
  expect(save()).toBeDisabled()
  await userEvent.type(field('Name'), 'Webshop')
  expect(field('Documents folder')).toHaveValue('webshop-2')
  await userEvent.type(field('Name'), ' Two')
  expect(field('Documents folder')).toHaveValue('webshop-two')
  await userEvent.clear(field('Documents folder'))
  await userEvent.type(field('Documents folder'), 'mine')
  await userEvent.type(field('Name'), ' Three')
  expect(field('Documents folder')).toHaveValue('mine')
  await userEvent.click(screen.getByRole('radio', { name: 'Green' }))
  await userEvent.type(field('Description'), 'What it is')
  await userEvent.click(save())
  expect(api.projectCreate).toHaveBeenCalledWith({ name: 'Webshop Two Three', color: '#2f7d4f', description: 'What it is', board: null, folder: 'mine' })
  expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ name: 'Webshop Two Three' }))
  expect(screen.queryByRole('dialog')).toBeNull()
})

test('an untouched folder is left to the app', async () => {
  const { api } = await open()
  await userEvent.type(field('Name'), 'Shop{Enter}')
  expect(api.projectCreate).toHaveBeenCalledWith({ name: 'Shop', color: PROJECT_COLORS[0], description: '', board: null })
})

test('a board of another project cannot be picked, a free one can', async () => {
  const { api } = await open({}, { projects: [project('p_1', 'Webshop', { board: 'shop' })] })
  expect(await screen.findByRole('option', { name: 'Shop (project Webshop)' })).toBeDisabled()
  await userEvent.type(field('Name'), 'New')
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Task board' }), 'main')
  await userEvent.click(save())
  expect(api.projectCreate).toHaveBeenCalledWith(expect.objectContaining({ board: 'main' }))
})

test('editing starts with what there is and sends only what changed', async () => {
  const p = project('p_1', 'Webshop', { board: 'elsewhere', description: 'Text', color: '#8a5a00' })
  const { api } = await open({ project: p }, { projects: [p] })
  expect(screen.getByRole('dialog', { name: 'Edit project' })).toBeInTheDocument()
  expect(screen.getByRole('combobox', { name: 'Task board' })).toHaveValue('elsewhere')
  await userEvent.type(field('Name'), ' 2')
  expect(field('Documents folder')).toHaveValue('p_1')
  await userEvent.click(save('Save'))
  expect(api.projectUpdate).toHaveBeenCalledWith('p_1', { name: 'Webshop 2' })
})

test.each([
  ['the color', () => userEvent.click(screen.getByRole('radio', { name: 'Gray' })), { color: '#4a4a4a' }],
  ['the description', () => userEvent.type(field('Description'), '!'), { description: 'Text!' }]
])('an edit of %s leaves the rest as another device may have changed it', async (_name, change, patch) => {
  const p = project('p_1', 'Webshop', { description: 'Text' })
  const { api } = await open({ project: p }, { projects: [p] })
  await change()
  await userEvent.click(save('Save'))
  expect(api.projectUpdate).toHaveBeenCalledWith('p_1', patch)
})

test('saving without a change sends nothing', async () => {
  const p = project('p_1', 'Webshop')
  const { api } = await open({ project: p }, { projects: [p] })
  await userEvent.click(save('Save'))
  expect(api.projectUpdate).not.toHaveBeenCalled()
})

test('another folder says that the documents stay where they are', async () => {
  const p = project('p_1', 'Webshop')
  const { api } = await open({ project: p }, { projects: [p] })
  await userEvent.type(field('Documents folder'), '-new')
  expect(screen.getByText(/documents stay in the old folder/)).toBeInTheDocument()
  await userEvent.click(save('Save'))
  expect(api.projectUpdate).toHaveBeenCalledWith('p_1', expect.objectContaining({ folder: 'p_1-new' }))
})

test.each([
  ['the color', () => userEvent.click(screen.getByRole('radio', { name: 'Gray' }))],
  ['the folder', () => userEvent.type(field('Documents folder'), 'mine')],
  ['the board', () => userEvent.selectOptions(screen.getByRole('combobox', { name: 'Task board' }), 'main')]
])('a click beside it does not throw away %s', async (_name, change) => {
  await open()
  await change()
  await userEvent.click(document.querySelector('.pd-backdrop')!, { pointerEventsCheck: 0 })
  expect(screen.getByRole('dialog')).toBeInTheDocument()
})

test('a click beside an untouched one closes it', async () => {
  await open()
  await userEvent.click(document.querySelector('.pd-backdrop')!, { pointerEventsCheck: 0 })
  expect(screen.queryByRole('dialog')).toBeNull()
})

test('a refusal is shown, and what was written stays', async () => {
  const { api } = await open()
  api.projectCreate.mockRejectedValueOnce(new Error(encodeError('projects.folderTaken')))
  await userEvent.type(field('Name'), 'Shop')
  await userEvent.click(save())
  expect(await screen.findByRole('alert')).toHaveTextContent(/folder/)
  expect(field('Name')).toHaveValue('Shop')
  expect(save()).toBeEnabled()
})

describe('ProjectPicker', () => {
  const list = [project('p_1', 'Webshop'), project('p_2', 'Old one', { archived: true }), project('p_3', 'Office')]
  async function pick(props: Partial<Parameters<typeof ProjectPicker>[0]> = {}) {
    const m = projectsApi({ projects: list })
    window.nisso = m.api as unknown as NissoApi
    const onChange = vi.fn()
    render(<><ProjectPicker value="p_1" onChange={onChange} {...props} /><ProjectDialogHost /></>)
    return { ...m, onChange, pill: await screen.findByRole('button', { name: /^Project:/ }) }
  }

  test('offers the active projects; none and a new one only where they are allowed', async () => {
    const { onChange, pill } = await pick()
    expect(pill).toHaveAccessibleName('Project: Webshop')
    await userEvent.click(pill)
    expect(screen.getAllByRole('menuitemradio').map((o) => [o.textContent, o.getAttribute('aria-checked')])).toEqual([['WWebshop', 'true'], ['OOffice', 'false']])
    expect(screen.queryByRole('menuitem')).toBeNull()
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Office' }))
    expect(onChange).toHaveBeenCalledWith('p_3')
  })

  test('none is null, and a new project is picked once it is made', async () => {
    const { onChange, pill } = await pick({ allowNone: true, allowNew: true })
    await userEvent.click(pill)
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'No project' }))
    expect(onChange).toHaveBeenLastCalledWith(null)
    await userEvent.click(pill)
    await userEvent.click(screen.getByRole('menuitem', { name: 'New project…' }))
    await userEvent.type(await screen.findByRole('textbox', { name: 'Name' }), 'Fresh{Enter}')
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith('p_4'))
  })

  test('is not there while projects are off', async () => {
    const { push } = await pick()
    await push({ enabled: false, projects: [] })
    expect(screen.queryByRole('button')).toBeNull()
  })
})

test('the description hint promises the bots only what they get', async () => {
  await open({}, { projectContext: true })
  expect(await screen.findByText(/^Bots get this in every conversation/)).toBeInTheDocument()
})

test('an engine without project context: the hint promises nothing to the bots', async () => {
  await open({}, { projectContext: false })
  expect(await screen.findByText('Say what the project is about.')).toBeInTheDocument()
  expect(screen.queryByText(/^Bots get this/)).toBeNull()
})
