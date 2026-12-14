import { act, renderHook } from '@testing-library/react'
import type { NissoApi } from '../../../shared/ipc'
import type { SharingOverview } from '../../../shared/sharing-host'
import { overview } from './fixtures'
import { useSharing } from './useSharing'

function mount() {
  const asked: { yes: (o: SharingOverview) => void; no: (e: Error) => void }[] = []
  let push: (o: SharingOverview) => void = () => {}
  window.nisso = { sharingGet: () => new Promise((yes, no) => asked.push({ yes, no })), onSharingChanged: (cb: typeof push) => ((push = cb), () => {}) } as unknown as NissoApi
  const { result } = renderHook(() => useSharing())
  return { asked, push: (o: SharingOverview) => act(() => push(o)), result, reload: () => act(async () => void result.current.reload()) }
}
const of = (address: string) => overview({ address })

test('an older answer does not hide a newer one', async () => {
  const m = mount()
  await m.reload()
  await act(async () => m.asked[1].yes(of('new')))
  await act(async () => m.asked[0].yes(of('old')))
  expect(m.result.current.overview?.address).toBe('new')
})

test('nor does an older failure, or an answer asked for before a push', async () => {
  const m = mount()
  await m.reload()
  await act(async () => m.asked[1].yes(of('new')))
  await act(async () => m.asked[0].no(new Error('x')))
  expect(m.result.current.error).toBeNull()
  await m.reload()
  m.push(of('pushed'))
  await act(async () => m.asked[2].yes(of('before')))
  expect(m.result.current.overview?.address).toBe('pushed')
})

test('a newer answer is not held up by an older one that comes first', async () => {
  const m = mount()
  await m.reload()
  await act(async () => m.asked[0].yes(of('old')))
  expect(m.result.current.overview?.address).toBe('old')
  await act(async () => m.asked[1].yes(of('new')))
  expect(m.result.current.overview?.address).toBe('new')
})
