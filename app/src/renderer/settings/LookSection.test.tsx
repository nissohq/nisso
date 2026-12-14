import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { NissoApi } from '../../shared/ipc'
import { loadBackground } from '../lib/background'
import { BackgroundPattern } from '../ui/BackgroundPattern'
import { LookSection } from './LookSection'

function mount(api: Partial<Record<keyof NissoApi, unknown>> = {}) {
  const fake = { getAppPrefs: vi.fn(async () => ({ theme: 'light' })), setAppPrefs: vi.fn(async (p: object) => p), ...api }
  window.nisso = fake as unknown as NissoApi
  render(<LookSection />)
  return fake
}
const pressed = (group: string) => within(screen.getByRole('group', { name: group })).getAllByRole('button').filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.textContent)

test('the theme switch shows the stored theme and saves a pick', async () => {
  const api = mount()
  await waitFor(() => expect(pressed('Light or dark')).toEqual(['Light']))
  fireEvent.click(screen.getByRole('button', { name: 'Dark' }))
  expect(api.setAppPrefs).toHaveBeenCalledWith({ theme: 'dark' })
  expect(pressed('Light or dark')).toEqual(['Dark'])
})

test('a theme that could not be saved goes back and says so', async () => {
  mount({ setAppPrefs: vi.fn(async () => Promise.reject(new Error('x'))) })
  await waitFor(() => expect(pressed('Light or dark')).toEqual(['Light']))
  fireEvent.click(screen.getByRole('button', { name: 'Dark' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('The theme could not be saved.')
  expect(pressed('Light or dark')).toEqual(['Light'])
})

test('the backgrounds: Arcs by default, the circle grid fourth, the plain one last', () => {
  mount()
  const group = screen.getAllByRole('group', { name: 'Background' }).at(-1)!
  expect(within(group).getAllByRole('button').map((b) => b.textContent)).toEqual(['Rings', 'Mosaic', 'Ring mosaic', 'Ring grid', 'Plain'])
  expect(pressed('Background')).toEqual(['Rings'])
})

test('an open view follows the pick at once, and the plain background draws nothing', () => {
  mount()
  const view = render(<BackgroundPattern />)
  expect(view.container.querySelector('.bgp')).toHaveAttribute('data-pattern', 'rings')
  fireEvent.click(screen.getByRole('button', { name: 'Ring grid' }))
  expect(view.container.querySelector('.bgp')).toHaveAttribute('data-pattern', 'ringGrid')
  fireEvent.click(screen.getByRole('button', { name: 'Plain' }))
  expect(view.container.querySelector('.bgp')).toBeNull()
  expect(loadBackground()).toBe('plain')
})
