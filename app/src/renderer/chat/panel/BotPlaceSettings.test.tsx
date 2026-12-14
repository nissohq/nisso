import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { BrowserState } from '../../../shared/browser'
import type { NissoApi } from '../../../shared/ipc'
import type { WorkPlace } from '../../../shared/screen'
import { BotPlaceSettings } from './BotPlaceSettings'
import { notifyPlaceChanged, onPlaceChanged } from './placeEvents'

const checked = async (name: string) => waitFor(() => expect(screen.getByRole('radio', { name })).toHaveAttribute('aria-checked', 'true'))

const bs = (enabled: boolean): BrowserState => ({ profile: 'vesper', enabled, tabs: [], control: 'bot' })

function api(over: { enabled?: boolean; place?: WorkPlace } = {}) {
  let enabled = over.enabled ?? false
  let place: WorkPlace = over.place ?? 'off'
  const a = {
    browserState: vi.fn(async () => bs(enabled)),
    browserSetEnabled: vi.fn(async (_p: string, on: boolean) => {
      enabled = on
      place = on ? 'browser' : 'off'
      return bs(on)
    }),
    screenGetPlace: vi.fn(async () => place),
    screenSetPlace: vi.fn(async (_p: string, p: WorkPlace) => {
      place = p
      enabled = p === 'auto' || p === 'browser'
      return p
    })
  }
  window.nisso = a as unknown as NissoApi
  return a
}

test('shows the browser switch and the place for the bot, with the mock wording', async () => {
  const a = api({ enabled: true, place: 'auto' })
  render(<BotPlaceSettings profile="vesper" />)
  const sw = await screen.findByRole('switch', { name: 'Use the browser' })
  await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'true'))
  expect(screen.getByText("vesper's own browser")).toBeInTheDocument()
  await checked('Automatic')
  expect(a.browserState).toHaveBeenCalledWith('vesper')
  expect(a.screenGetPlace).toHaveBeenCalledWith('vesper')
})

test('the switch calls browserSetEnabled, re-reads the place and announces it', async () => {
  const a = api({ enabled: false, place: 'off' })
  const heard: string[] = []
  const off = onPlaceChanged((p) => heard.push(p))
  render(<BotPlaceSettings profile="vesper" />)
  const sw = await screen.findByRole('switch', { name: 'Use the browser' })
  await waitFor(() => expect(sw).toBeEnabled())
  expect(screen.getByText('Off: vesper does not open web pages')).toBeInTheDocument()
  await userEvent.click(sw)
  expect(a.browserSetEnabled).toHaveBeenCalledWith('vesper', true)
  await checked('Browser only')
  expect(sw).toHaveAttribute('aria-checked', 'true')
  expect(heard).toEqual(['vesper'])
  off()
})

test('a failed switch goes back and says so', async () => {
  const a = api({ enabled: false })
  a.browserSetEnabled.mockRejectedValue(new Error('x'))
  render(<BotPlaceSettings profile="vesper" />)
  const sw = await screen.findByRole('switch', { name: 'Use the browser' })
  await waitFor(() => expect(sw).toBeEnabled())
  await userEvent.click(sw)
  expect(await screen.findByRole('alert')).toHaveTextContent('That failed')
  expect(sw).toHaveAttribute('aria-checked', 'false')
})

test('the grid shows four places and Own desktop as a disabled "Later" tile; picking calls screenSetPlace', async () => {
  const a = api({ place: 'local' })
  render(<BotPlaceSettings profile="vesper" />)
  await checked('This Mac')
  const tiles = within(screen.getByRole('radiogroup', { name: 'Where it works' })).getAllByRole('radio')
  expect(tiles.map((t) => t.getAttribute('aria-label'))).toEqual(['Automatic', 'Browser only', 'This Mac', 'Off', 'Own desktop'])
  expect(tiles[4]).toHaveAttribute('aria-disabled', 'true')
  expect(tiles[4]).toHaveTextContent('Later')
  await userEvent.click(tiles[4])
  expect(a.screenSetPlace).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('radio', { name: 'Browser only' }))
  expect(a.screenSetPlace).toHaveBeenCalledWith('vesper', 'browser')
  await checked('Browser only')
  await waitFor(() => expect(screen.getByRole('switch', { name: 'Use the browser' })).toHaveAttribute('aria-checked', 'true'))
})

test('a failed place change restores the old place', async () => {
  const a = api({ place: 'auto', enabled: true })
  a.screenSetPlace.mockRejectedValue(new Error('x'))
  render(<BotPlaceSettings profile="vesper" />)
  await checked('Automatic')
  await userEvent.click(screen.getByRole('radio', { name: 'Off' }))
  expect(await screen.findByRole('alert')).toBeInTheDocument()
  await checked('Automatic')
})

test('a place changed elsewhere is picked up', async () => {
  const a = api({ place: 'auto', enabled: true })
  render(<BotPlaceSettings profile="vesper" />)
  await checked('Automatic')
  a.screenGetPlace.mockResolvedValue('local')
  act(() => notifyPlaceChanged('vesper'))
  await checked('This Mac')
})
