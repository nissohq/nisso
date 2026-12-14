import { render, screen } from '@testing-library/react'
import type { NissoApi } from '../../shared/ipc'
import { pickPlan, remainingText, resetText, SubscriptionUsage } from './SubscriptionUsage'

const prov = (slug: string, usage: any[] = []) => ({ slug, name: slug, isCurrent: false, models: [], usage })

test('shows the Claude plan windows with percent and reset; hidden without usage', async () => {
  const adminModelOptions = vi.fn(async () => ({
    model: 'x', provider: 'anthropic',
    providers: [
      prov('openrouter'),
      prov('anthropic', [
        { label: 'Current week', usedPercent: 42, resetsAt: '2026-11-29T22:00:00Z', scope: 'account' },
        { label: 'Current session', usedPercent: 85, resetsAt: null, scope: 'account' }
      ])
    ]
  }))
  window.nisso = { adminModelOptions } as unknown as NissoApi
  render(<SubscriptionUsage />)
  expect(await screen.findByRole('region', { name: 'Claude subscription usage' })).toBeInTheDocument()
  expect(screen.queryByText('Claude subscription')).toBeNull()
  expect(screen.getByRole('meter', { name: 'Weekly limit' })).toHaveAttribute('aria-valuenow', '42')
  expect(screen.getByRole('meter', { name: '5-hour limit' })).toHaveClass('usage-warn')
  expect(adminModelOptions).toHaveBeenCalledWith('default')
})

test('renders nothing when no provider reports usage', async () => {
  const adminModelOptions = vi.fn(async () => ({ model: '', provider: '', providers: [prov('anthropic')] }))
  window.nisso = { adminModelOptions } as unknown as NissoApi
  const { container } = render(<SubscriptionUsage />)
  await new Promise((r) => setTimeout(r, 0))
  expect(container).toBeEmptyDOMElement()
})

test('pickPlan prefers Claude; resetText says today / tomorrow / weekday', () => {
  expect(pickPlan([prov('codex', [{ label: 'a', usedPercent: 1, resetsAt: null, scope: 'account' }]), prov('anthropic', [{ label: 'b', usedPercent: 2, resetsAt: null, scope: 'account' }])])?.slug).toBe('anthropic')
  const now = new Date(2026, 10, 24, 10, 0)
  expect(resetText(new Date(2026, 10, 24, 18, 40).toISOString(), now)).toBe('06:40 PM')
  expect(resetText(new Date(2026, 10, 25, 9, 0).toISOString(), now)).toBe('tomorrow 09:00 AM')
  expect(resetText(null, now)).toBe('')
})

test('remainingText: days+hours, hours+minutes, minutes; nothing when past or unknown', () => {
  const now = Date.UTC(2026, 10, 24, 10, 0)
  expect(remainingText(new Date(now + (5 * 24 + 3) * 3600_000 + 20 * 60_000).toISOString(), now)).toBe('5d 3h')
  expect(remainingText(new Date(now + 2 * 3600_000 + 14 * 60_000).toISOString(), now)).toBe('2h 14m')
  expect(remainingText(new Date(now + 38 * 60_000).toISOString(), now)).toBe('38m')
  expect(remainingText(new Date(now - 1000).toISOString(), now)).toBe('')
  expect(remainingText(null, now)).toBe('')
})

test('one line: short names, the 5-hour window first, the time left of the window closest to its limit', async () => {
  window.nisso = {
    adminModelOptions: vi.fn(async () => ({
      model: '', provider: 'anthropic',
      providers: [prov('anthropic', [
        { label: 'Current week', usedPercent: 43, resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(), scope: 'account' },
        { label: 'Current session', usedPercent: 12, resetsAt: new Date(Date.now() + 2 * 3600_000).toISOString(), scope: 'account' }
      ])]
    }))
  } as unknown as NissoApi
  const { container } = render(<SubscriptionUsage />)
  const region = await screen.findByRole('region', { name: 'Claude subscription usage' })
  expect(screen.getAllByRole('meter').map((m) => m.textContent)).toEqual(['5h 12%', 'week 43%'])
  expect(container.querySelector('.usage-left')!.textContent).toMatch(/^[23]d \d+h$/)
  // Both windows are spelled out in the tooltip.
  expect(region.title).toMatch(/^5-hour: 12% used.*\nWeekly: 43% used/)
})
