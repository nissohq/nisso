import { expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { UnpairSection } from './UnpairSection'

it('asks once more, then removes this phone; nothing is shown without a device key', async () => {
  const unpair = vi.fn(async () => undefined)
  const { unmount } = render(<UnpairSection client={{ unpair }} />)
  // The Mac's public address has it too, not only a VPS.
  expect(screen.getByText('Nisso forgets this phone. You can pair it again later.')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Unpair this phone' }))
  expect(unpair).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Yes, unpair' }))
  expect(unpair).toHaveBeenCalledTimes(1)
  unmount()
  const { container } = render(<UnpairSection client={{}} />)
  expect(container).toBeEmptyDOMElement()
})
