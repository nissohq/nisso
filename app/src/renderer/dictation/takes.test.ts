import { afterEach, expect, it, vi } from 'vitest'
import { record, type RecordingEvents } from './recorder'
import { mountField, recordingPlace, resetTakes, startTake, takeOf } from './takes'

vi.mock('./recorder', () => ({ record: vi.fn() }))
afterEach(resetTakes)

it('a recording that has failed by the time it is handed over does not block the next one', () => {
  const run = { stop: vi.fn(), cancel: vi.fn() }
  vi.mocked(record).mockImplementationOnce((on: RecordingEvents) => (on.failed('broken'), run))
  vi.mocked(record).mockImplementation(() => run)
  const field = { place: 'a', insert: vi.fn() }
  mountField(field)
  const others = vi.fn()
  window.addEventListener('keydown', others)
  startTake(field)
  expect(takeOf('a')).toMatchObject({ phase: 'note', note: 'broken' })
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  expect(others).toHaveBeenCalledOnce()
  startTake(field)
  expect(recordingPlace()).toBe('a')
  window.removeEventListener('keydown', others)
})
