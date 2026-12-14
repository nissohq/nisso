import { act, renderHook, waitFor } from '@testing-library/react'
import { encodeError } from '../../../../shared/i18n/errors'
import { usePlace } from './useScreen'

test('a coded error from setting the place shows as translated text', async () => {
  const ipcError = new Error(`Error invoking remote method 'screen:setPlace': Error: ${encodeError('screen.toolsetUnavailable', { name: 'browser' })}`)
  ;(window as unknown as { nisso: unknown }).nisso = {
    screenGetPlace: vi.fn(async () => 'browser'),
    screenSetPlace: vi.fn(async () => {
      throw ipcError
    })
  }
  const { result } = renderHook(() => usePlace('basil'))
  await waitFor(() => expect(result.current.place).toBe('browser'))
  await act(() => result.current.set('local'))
  expect(result.current.error).toBe('The browser toolset is not available for this bot.')
  expect(result.current.place).toBe('browser')
})
