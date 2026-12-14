import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NissoApi } from '../../../shared/ipc'
import { onOpenInfoTab } from './infoTab'
import { PlaceChip } from './PlaceChip'
import { notifyPlaceChanged } from './placeEvents'

function api(place: string) {
  const screenGetPlace = vi.fn(async () => place)
  window.nisso = { screenGetPlace } as unknown as NissoApi
  return screenGetPlace
}

test('shows where the bot works, read-only, and opens the Screen tab on click', async () => {
  api('auto')
  const seen: unknown[] = []
  const off = onOpenInfoTab((d) => seen.push(d))
  render(<PlaceChip profile="default" sessionKey="default:s1" />)
  const chip = await screen.findByRole('button', { name: 'Where it works: Automatic' })
  expect(chip).toHaveTextContent('◍ Automatic')
  await userEvent.click(chip)
  expect(seen).toEqual([{ sessionKey: 'default:s1', tab: 'screen' }])
  off()
})

test('the four places have their Hungarian labels, and a change elsewhere is picked up', async () => {
  const get = api('browser')
  render(<PlaceChip profile="default" sessionKey="default:s1" />)
  expect(await screen.findByText(/Browser only/)).toBeInTheDocument()
  get.mockResolvedValue('off')
  act(() => notifyPlaceChanged('default'))
  expect(await screen.findByText(/Off/)).toBeInTheDocument()
  get.mockResolvedValue('local')
  act(() => notifyPlaceChanged('other'))
  act(() => notifyPlaceChanged('default'))
  expect(await screen.findByText(/This Mac/)).toBeInTheDocument()
})

test('a new conversation (no key) shows plain text; no API means no chip', async () => {
  api('auto')
  const { unmount } = render(<PlaceChip profile="default" sessionKey={null} />)
  expect(await screen.findByText(/Automatic/)).toBeInTheDocument()
  expect(screen.queryByRole('button')).toBeNull()
  unmount()
  window.nisso = {} as unknown as NissoApi
  const r = render(<PlaceChip profile="default" sessionKey="k" />)
  expect(r.container).toBeEmptyDOMElement()
})
