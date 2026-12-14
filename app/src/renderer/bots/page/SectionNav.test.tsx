import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SectionNav } from './SectionNav'

test('counts, dots, the Settings label and the current section', async () => {
  const onSelect = vi.fn()
  const { container } = render(<SectionNav section="tools" onSelect={onSelect} counts={{ conversations: 18, runs: 24, cron: 2 }} dots={{ tools: 'warn' }} />)
  const nav = screen.getByRole('navigation', { name: 'Bot sections' })
  expect(within(nav).getByRole('button', { name: /^Conversations\s*18$/ })).toBeInTheDocument()
  expect(within(nav).getByRole('button', { name: /^Scheduled jobs\s*2$/ })).toBeInTheDocument()
  expect(within(nav).getByRole('button', { name: /^Tools/ })).toHaveAttribute('aria-current', 'page')
  expect(container.querySelector('.bp-nav-dot-warn')).not.toBeNull()
  // "Settings" sits right before Personality
  const labels = [...nav.querySelectorAll('.bp-nav-head, .bp-nav-item')].map((e) => e.textContent?.replace(/\d+$/, ''))
  expect(labels.indexOf('Settings')).toBe(labels.findIndex((l) => l?.startsWith('Personality')) - 1)
  await userEvent.click(within(nav).getByRole('button', { name: /^MCP/ }))
  expect(onSelect).toHaveBeenCalledWith('mcp')
})
