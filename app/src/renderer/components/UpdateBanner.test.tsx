import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { NissoApi } from '../../shared/ipc'
import { IDLE_UPDATE_STATE, type UpdateState } from '../../shared/updates'
import { UpdateBanner, resetUpdateBannerDismissal } from './UpdateBanner'

const BASE: UpdateState = { ...IDLE_UPDATE_STATE, current: '0.1.0', enabled: true }
const READY: UpdateState = { ...BASE, phase: 'ready', version: '1.4.0', notesUrl: 'https://github.com/o/r/releases/tag/v1.4.0', notes: { hu: ['Faster start.', 'Fewer failures.'], en: ['Faster start.', 'Fewer failures.'] } }

function mount(initial: UpdateState, restart: (force?: boolean) => Promise<string> = async () => 'restarting') {
  let push: (s: UpdateState) => void = () => {}
  const api = {
    updateState: vi.fn(async () => initial),
    onUpdateState: vi.fn((cb: (s: UpdateState) => void) => ((push = cb), () => {})),
    updateRestart: vi.fn(restart),
    updateDownload: vi.fn(async () => ({ ...initial, phase: 'downloading', percent: 0 })),
    openExternal: vi.fn(async () => {})
  }
  window.nisso = api as unknown as NissoApi
  const r = render(<UpdateBanner />)
  return { api, r, push: (s: UpdateState) => act(() => push(s)) }
}

beforeEach(() => {
  resetUpdateBannerDismissal()
})

test('ready: the copy, "What\'s new?" opens and closes the notes in the banner, restart installs', async () => {
  const { api } = mount(READY)
  const banner = await screen.findByRole('status')
  expect(banner).toHaveTextContent('New version ready (1.4.0). After a restart the new Nisso runs, and your conversations stay.')
  const link = within(banner).getByRole('button', { name: "What's new?" })
  expect(link).toHaveAttribute('aria-expanded', 'false')
  expect(within(banner).queryByRole('list')).toBeNull()
  fireEvent.click(link)
  expect(link).toHaveAttribute('aria-expanded', 'true')
  expect(within(banner).getAllByRole('listitem').map((l) => l.textContent)).toEqual(['Faster start.', 'Fewer failures.'])
  fireEvent.click(link)
  expect(within(banner).queryByRole('list')).toBeNull()
  fireEvent.click(within(banner).getByRole('button', { name: 'Restart now' }))
  await waitFor(() => expect(api.updateRestart).toHaveBeenCalledWith(false))
})

test('no notes in the feed: no "What\'s new?" link', async () => {
  mount({ ...READY, notes: null })
  await screen.findByRole('button', { name: 'Restart now' })
  expect(screen.queryByRole('button', { name: "What's new?" })).toBeNull()
})

test('while the restart is prepared the banner says so and cannot be pressed again', async () => {
  const { push } = mount(READY)
  await screen.findByRole('button', { name: 'Restart now' })
  push({ ...READY, installing: true })
  expect(screen.getByRole('button', { name: 'Restarting…' })).toBeDisabled()
  expect(screen.getByRole('status')).toHaveTextContent('Nisso will close and start again by itself')
  expect(screen.queryByRole('button', { name: 'Later' })).toBeNull()
  // A failed install gives the button back.
  push({ ...READY, error: '⟦errors.updates.installFailed⟧{}' })
  expect(screen.getByRole('button', { name: 'Restart now' })).toBeEnabled()
})

test('downloading shows the version, the percent and a progress bar', async () => {
  const { push } = mount({ ...BASE, phase: 'downloading', version: '1.4.0', percent: 0 })
  expect(await screen.findByText('Downloading a new Nisso version (1.4.0)… 0%')).toBeInTheDocument()
  push({ ...BASE, phase: 'downloading', version: '1.4.0', percent: 42 })
  expect(screen.getByText('Downloading a new Nisso version (1.4.0)… 42%')).toBeInTheDocument()
  expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '42')
})

test('available (automatic download off): "Download" starts the download', async () => {
  const { api } = mount({ ...BASE, phase: 'available', version: '1.4.0', autoDownload: false })
  expect(await screen.findByText('New version available (1.4.0)')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Download' }))
  await waitFor(() => expect(api.updateDownload).toHaveBeenCalled())
  expect(await screen.findByText('Downloading a new Nisso version (1.4.0)… 0%')).toBeInTheDocument()
})

test('"Later" hides the banner until a newer version', async () => {
  const { r, push } = mount(READY)
  fireEvent.click(await screen.findByRole('button', { name: 'Later' }))
  expect(r.container).toBeEmptyDOMElement()
  push({ ...READY })
  expect(r.container).toBeEmptyDOMElement()
  push({ ...READY, version: '1.5.0' })
  expect(await screen.findByText('New version ready (1.5.0).')).toBeInTheDocument()
})

test('error, checking and idle show nothing; a pushed ready state appears', async () => {
  const { r, push, api } = mount({ ...BASE, phase: 'error', error: '⟦updates.checkFailed⟧{}' })
  await waitFor(() => expect(api.updateState).toHaveBeenCalled())
  expect(r.container).toBeEmptyDOMElement()
  push({ ...BASE, phase: 'checking' })
  expect(r.container).toBeEmptyDOMElement()
  push(BASE)
  expect(r.container).toBeEmptyDOMElement()
  push(READY)
  expect(await screen.findByRole('button', { name: 'Restart now' })).toBeInTheDocument()
})

test('manual install: the banner says to drag the app', async () => {
  mount({ ...READY, manual: true })
  expect(await screen.findByText(/Drag the Nisso icon to the Applications folder/)).toBeInTheDocument()
})

test('confirm asks before restarting', async () => {
  const { api } = mount(READY, async (force) => (force ? 'restarting' : 'confirm'))
  fireEvent.click(await screen.findByRole('button', { name: 'Restart now' }))
  const dialog = await screen.findByRole('alertdialog', { name: 'A bot is working' })
  expect(dialog).toHaveTextContent('Restarting now stops the running turn.')
  fireEvent.click(within(dialog).getByRole('button', { name: 'Later' }))
  expect(screen.queryByRole('alertdialog')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Restart now' }))
  const again = await screen.findByRole('alertdialog')
  fireEvent.click(within(again).getByRole('button', { name: 'Restart now' }))
  await waitFor(() => expect(api.updateRestart).toHaveBeenLastCalledWith(true))
})

test('the engine part of the download has its own words', async () => {
  mount({ ...BASE, phase: 'downloading', version: '1.4.0', percent: 40, part: 'engine' })
  expect(await screen.findByRole('status')).toHaveTextContent('Downloading the engine it needs (1.4.0)… 40%')
})

test('ready without its engine: the banner says one more restart will come', async () => {
  mount({ ...READY, engineLater: true })
  expect(await screen.findByRole('status')).toHaveTextContent('Nisso fetches it after the restart, then asks for one more.')
})

test('a new engine waits for a restart: the banner offers it, and Later hides only that', async () => {
  const { api, push } = mount({ ...BASE, engineReady: true })
  expect(await screen.findByRole('status')).toHaveTextContent('The new engine has arrived too. After a restart the bots work with it.')
  fireEvent.click(screen.getByRole('button', { name: 'Restart now' }))
  await waitFor(() => expect(api.updateRestart).toHaveBeenCalledWith(false))
  fireEvent.click(screen.getByRole('button', { name: 'Later' }))
  expect(screen.queryByRole('status')).toBeNull()
  push({ ...READY, engineReady: true })
  expect(screen.getByRole('status')).toHaveTextContent('New version ready (1.4.0).')
})
