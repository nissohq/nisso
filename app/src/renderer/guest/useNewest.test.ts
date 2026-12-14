import { renderHook } from '@testing-library/react'
import { LIMITS } from '../ui/heavy'
import { useNewest } from './useNewest'

const before = { ...LIMITS }
afterEach(() => void Object.assign(LIMITS, before))
const list = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ({ id: `${from + i}` }))

test.each(['failed', 'was empty'])('an "older" that %s is not made up for later', () => {
  LIMITS.shown = 2
  const h = renderHook(({ rows, loading }) => useNewest(rows, loading), { initialProps: { rows: list(5, 6), loading: false } })
  const first = () => h.result.current.shown[0].id
  h.result.current.fetched()
  h.rerender({ rows: list(5, 6), loading: true })
  h.rerender({ rows: list(5, 6), loading: false })
  // Loaded again, with older ones that nobody asked for.
  h.rerender({ rows: list(1, 6), loading: false })
  expect(first()).toBe('5')
  // One that brings some shows them.
  h.result.current.more()
  h.rerender({ rows: list(1, 6), loading: false })
  h.result.current.more()
  h.rerender({ rows: list(1, 6), loading: false })
  expect(first()).toBe('1')
  h.result.current.fetched()
  h.rerender({ rows: list(1, 6), loading: true })
  h.rerender({ rows: list(-5, 6), loading: false })
  expect(first()).toBe('-1')
})
