import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { RowContextMenu, type RowMenuItem } from './RowContextMenu'

const onSelect = vi.fn()
const ITEMS: RowMenuItem[] = [
  { label: 'Rename', onSelect },
  { id: 'a', label: 'Webshop', checked: true, section: 'Move to project', onSelect },
  { id: 'b', label: 'Office', checked: false, onSelect },
  { label: 'Delete', confirm: 'Delete?', separator: true, onSelect }
]

function Page() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Row</button>
      {open && <RowContextMenu x={1} y={1} items={ITEMS} onClose={() => setOpen(false)} />}
    </>
  )
}

async function open() {
  render(<Page />)
  await userEvent.click(screen.getByRole('button', { name: 'Row' }))
}
beforeEach(() => onSelect.mockClear())

test('the first item has the focus, and the arrows go round', async () => {
  await open()
  const item = (name: string) => screen.getByText(name).closest('button')
  expect(item('Rename')).toHaveFocus()
  for (const [key, name] of [['{ArrowDown}', 'Webshop'], ['{ArrowDown}', 'Office'], ['{ArrowDown}', 'Delete'], ['{ArrowDown}', 'Rename'], ['{ArrowUp}', 'Delete'], ['{Home}', 'Rename'], ['{End}', 'Delete']]) {
    await userEvent.keyboard(key)
    expect(item(name)).toHaveFocus()
  }
})

test('Escape and a choice give the focus back', async () => {
  await open()
  await userEvent.keyboard('{Escape}')
  expect(screen.queryByRole('menu')).toBeNull()
  expect(screen.getByRole('button', { name: 'Row' })).toHaveFocus()
  await userEvent.keyboard('{Enter}')
  await userEvent.keyboard('{ArrowDown}{Enter}')
  expect(onSelect).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('button', { name: 'Row' })).toHaveFocus()
})

test('a section is a group with its name, and holds no other items', async () => {
  await open()
  const group = within(screen.getByRole('group', { name: 'Move to project' }))
  expect(group.getAllByRole('menuitemradio').map((i) => i.textContent)).toEqual(['Webshop', 'Office'])
  expect(group.queryByRole('menuitem')).toBeNull()
})

test('asking again keeps the focus on the same item', async () => {
  await open()
  await userEvent.keyboard('{End}{Enter}')
  expect(screen.getByRole('menuitem', { name: 'Delete?' })).toHaveFocus()
  expect(onSelect).not.toHaveBeenCalled()
})
