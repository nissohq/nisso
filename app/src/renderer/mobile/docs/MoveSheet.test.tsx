import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { NissoApi } from '../../../shared/ipc'
import { MoveSheet, placeOf } from './MoveSheet'

const R = '/h/Documents/Nisso'
const dir = (name: string) => ({ name, path: `${R}/${name}`, isDir: true, hidden: false })

test('a folder is not offered as a place to move it into, nor anything inside it', async () => {
  window.nisso = {
    docsList: vi.fn(async (p: string) => ({ entries: p === R ? [dir('acme'), dir('archive'), { name: 'q1.md', path: `${R}/q1.md`, isDir: false, hidden: false }] : [] }))
  } as unknown as NissoApi
  const onMove = vi.fn()
  render(<MoveSheet paths={[`${R}/acme`]} place={{ label: 'Nisso', path: R }} onMove={onMove} onCancel={() => {}} />)
  expect(await screen.findByRole('button', { name: 'archive' })).toBeInTheDocument()
  // Not into itself; files are no destination.
  expect(screen.queryByRole('button', { name: 'acme' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'q1.md' })).toBeNull()
  // Where it is already: no move.
  expect(screen.getByRole('button', { name: 'Move here' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'archive' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Move here' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: 'Move here' }))
  expect(onMove).toHaveBeenCalledWith(`${R}/archive`)
})

test('the place of a path is the deepest one holding it', () => {
  const places = [{ label: 'Home', path: '/h' }, { label: 'Nisso', path: R }]
  expect(placeOf(places, `${R}/a/b.md`)?.label).toBe('Nisso')
  expect(placeOf(places, '/h/x.md')?.label).toBe('Home')
  expect(placeOf(places, '/elsewhere/x.md')).toBeNull()
})
