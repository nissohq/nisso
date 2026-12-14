import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

/** Goes to the Bots page through the Cmd+K palette (the sidebar has no Bots row; bots live under Team). */
export async function openBotsPage(): Promise<void> {
  await userEvent.keyboard('{Meta>}k{/Meta}')
  await userEvent.type(await screen.findByRole('combobox'), 'Bots')
  await userEvent.keyboard('{Enter}')
}
