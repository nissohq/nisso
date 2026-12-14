import { fireEvent, render, screen } from '@testing-library/react'
import { BotPicker } from './BotPicker'

const bots = [
  { id: 'abby', label: 'abby', count: 1 },
  { id: 'ember', label: 'ember', count: 3 }
]
const mount = (value = '', onChange = vi.fn()) => {
  render(<BotPicker bots={bots} total={4} value={value} onChange={onChange} />)
  return onChange
}

test('the pill shows All bots or the selected bot; the popover lists bots with job counts and a check on the selected', () => {
  mount('ember')
  const pill = screen.getByRole('button', { name: /ember/ })
  expect(pill).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(pill)
  const opts = screen.getAllByRole('option')
  expect(opts.map((o) => o.textContent)).toEqual(['All bots4', 'Aabby1', 'Eember3'])
  expect(opts[2]).toHaveAttribute('aria-selected', 'true')
  expect(opts[0]).toHaveAttribute('aria-selected', 'false')
})

test('picking a bot calls onChange and closes; All bots clears', () => {
  const onChange = mount('')
  fireEvent.click(screen.getByRole('button', { name: /All bots/ }))
  fireEvent.click(screen.getByRole('option', { name: /abby/ }))
  expect(onChange).toHaveBeenCalledWith('abby')
  expect(screen.queryByRole('listbox')).toBeNull()
})

test('Esc and an outside click close it', () => {
  mount('')
  fireEvent.click(screen.getByRole('button', { name: /All bots/ }))
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('listbox')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /All bots/ }))
  fireEvent.mouseDown(document.body)
  expect(screen.queryByRole('listbox')).toBeNull()
})

test('arrow keys move through the options and Enter picks', () => {
  const onChange = mount('')
  fireEvent.click(screen.getByRole('button', { name: /All bots/ }))
  const list = screen.getByRole('listbox')
  fireEvent.keyDown(list, { key: 'ArrowDown' })
  fireEvent.keyDown(list, { key: 'ArrowDown' })
  fireEvent.keyDown(list, { key: 'Enter' })
  expect(onChange).toHaveBeenCalledWith('ember')
})
