import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NissoApi } from '../../shared/ipc'
import { DocToolsSetting } from './DocToolsSetting'

test('shows the bot doc tools switch (default on) and turns it off for that bot', async () => {
  const docSetToolsEnabled = vi.fn(async (_p: string, on: boolean) => on)
  window.nisso = { docToolsEnabled: vi.fn(async () => true), docSetToolsEnabled } as unknown as NissoApi
  render(<DocToolsSetting profile="nim" />)
  const sw = await screen.findByRole('switch', { name: 'Enabled: document tools' })
  expect(sw).toHaveAttribute('aria-checked', 'true')
  await userEvent.click(sw)
  expect(docSetToolsEnabled).toHaveBeenCalledWith('nim', false)
  await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'false'))
})
