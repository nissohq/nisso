// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createBoardChangeNotifier } from './board-changes'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it('debounces per board by 500 ms and emits each board once', () => {
  const emit = vi.fn()
  const n = createBoardChangeNotifier(emit)
  n.changed('a')
  vi.advanceTimersByTime(300)
  n.changed('a')
  n.changed('b')
  vi.advanceTimersByTime(499)
  expect(emit).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(emit).toHaveBeenCalledWith('a')
  expect(emit).toHaveBeenCalledWith('b')
  expect(emit).toHaveBeenCalledTimes(2)
})

it('ignores empty batches and cancels pending emits on dispose', () => {
  const emit = vi.fn()
  const n = createBoardChangeNotifier(emit)
  n.changed('a', 0)
  n.changed('b')
  n.dispose()
  vi.advanceTimersByTime(1000)
  expect(emit).not.toHaveBeenCalled()
})
