import { fireEvent, render, screen, within } from '@testing-library/react'
import type { NissoApi } from '../../../shared/ipc'
import { MemorySourceTab } from '../MemorySourceTab'
import { layoutGraph, placeLabels, type LabelSpot } from './EntityMap'
import type { MemViewInfo } from '../../../shared/memory-view'

function mount(info: MemViewInfo = { kind: 'hindsight', types: ['world', 'experience', 'observation'], dailyLog: false }) {
  const api = {
    adminMemoryEntries: vi.fn(async () => []),
    memInfo: vi.fn(async () => info),
    memBanks: vi.fn(async () => ({ banks: [{ id: 'nisso-default', name: 'nisso-default', factCount: 40070, lastWriteAt: null }, { id: 'nisso-dev', name: 'nisso-dev', factCount: 10, lastWriteAt: null }], defaultBank: 'nisso-default' })),
    memStats: vi.fn(async () => ({ memories: 40070, links: 1, documents: 2701, byType: { world: 23386, experience: 3117, observation: 13567 }, lastWriteAt: null, pending: 0 })),
    memGraph: vi.fn(async () => ({ nodes: [{ id: 'a', label: 'Anna', mentions: 10 }], edges: [], totalEntities: 1 })),
    memItems: vi.fn(async () => ({ items: [{ id: 'm1', text: 'Anna likes coffee', when: '2026-11-24', involving: null, type: 'world', date: null, entities: [] }], total: 1 })),
    memTimeseries: vi.fn(async () => [{ time: '2026-11-24T00:00:00Z', counts: { world: 5, experience: 1, observation: 2 } }]),
    memEntity: vi.fn(),
    memDailyLog: vi.fn(async (_b: string, date: string | null) => ({ dates: ['2026-12-10', '2026-12-09'], log: { date: date ?? '2026-12-10', entries: [{ time: '09:15', content: 'done Stocktaking', kind: 'entry' }, { time: '23:00', content: 'Nyugodt day', kind: 'digest' }] } }))
  }
  window.nisso = api as unknown as NissoApi
  localStorage.removeItem('nisso.memorySource')
  render(<MemorySourceTab />)
  return api
}

test('switches between the engine memory and Hindsight; remembers the choice', async () => {
  const api = mount()
  expect(screen.getByRole('radio', { name: 'Notes' })).toHaveAttribute('aria-checked', 'true')
  fireEvent.click(await screen.findByRole('radio', { name: 'Hindsight' }))
  expect(await screen.findByLabelText('Summary')).toHaveTextContent('40,070 memories')
  expect(api.memBanks).toHaveBeenCalledWith('default')
  expect(api.memGraph).toHaveBeenCalledWith('nisso-default', 300, 1)
  expect(localStorage.getItem('nisso.memorySource')).toBe('backend')
})

test('Memories lists memories with their type; Timeline draws a bar per day', async () => {
  const api = mount()
  fireEvent.click(await screen.findByRole('radio', { name: 'Hindsight' }))
  fireEvent.click(await screen.findByRole('tab', { name: 'Memories' }))
  expect(await screen.findByText('Anna likes coffee')).toBeInTheDocument()
  expect(screen.getByText('Fact', { selector: '.hs-type' })).toBeInTheDocument()
  fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Type' })).getByRole('radio', { name: 'Observation' }))
  expect(api.memItems).toHaveBeenLastCalledWith('nisso-default', { q: undefined, type: 'observation', limit: 50, offset: 0 })
  fireEvent.click(screen.getByRole('tab', { name: 'Timeline' }))
  expect(await screen.findByRole('img', { name: 'Daily memories bar chart' })).toBeInTheDocument()
})

test('HindsightView renders a byType record with unknown keys', async () => {
  const api = mount()
  api.memStats.mockResolvedValue({ memories: 7, links: 0, documents: 0, byType: { warm: 4, hot: 2, mystery: 1 } as never, lastWriteAt: null, pending: 0 })
  fireEvent.click(await screen.findByRole('radio', { name: 'Hindsight' }))
  const sum = await screen.findByLabelText('Summary')
  expect(sum).toHaveTextContent('2 fresh')
  expect(sum).toHaveTextContent('4 lasting')
  expect(sum).toHaveTextContent('1 mystery')
})

test('layoutGraph keeps every node inside the unit box', () => {
  const nodes = Array.from({ length: 30 }, (_, i) => ({ id: `n${i}`, label: `n${i}`, mentions: i + 1 }))
  const edges = nodes.slice(1).map((n, i) => ({ source: 'n0', target: n.id, weight: i }))
  const pos = layoutGraph({ nodes, edges, totalEntities: 30 })
  expect(pos.size).toBe(30)
  for (const p of pos.values()) expect(Math.max(Math.abs(p.x), Math.abs(p.y))).toBeLessThanOrEqual(1.0001)
})

describe('placeLabels', () => {
  const spot = (id: string, x: number, y: number, o: Partial<LabelSpot> = {}): LabelSpot => ({ id, x, y, r: 10, w: 60, h: 14, ...o })

  test('a name goes under its circle', () => {
    expect(placeLabels([spot('a', 100, 100)], [{ id: 'a', x: 100, y: 100, r: 10 }]).get('a')).toBe(113)
  })

  test('two names never lie on each other: the second goes above, or is left out', () => {
    const near = [spot('a', 100, 100), spot('b', 145, 100), spot('c', 122, 100)]
    const at = placeLabels(near, near)
    expect(at.get('a')).toBe(113)
    expect(at.get('b')).toBe(73)
    expect(at.has('c')).toBe(false)
  })

  test('a name does not lie under another circle', () => {
    const a = spot('a', 100, 100)
    expect(placeLabels([a], [a, { id: 'b', x: 100, y: 125, r: 10 }]).get('a')).toBe(73)
  })

  test('between two circles a name is shown over one rather than left out', () => {
    const a = spot('a', 100, 100)
    const around = [{ id: 'b', x: 100, y: 125, r: 15 }, { id: 'c', x: 100, y: 75, r: 15 }]
    expect(placeLabels([a], [a, ...around]).get('a')).toBe(113)
  })

  test('the picked entity always has its name', () => {
    const near = [spot('a', 100, 100), spot('b', 145, 100), spot('c', 122, 100, { always: true })]
    expect(placeLabels(near, near).get('c')).toBe(113)
  })
})

const NISSO: MemViewInfo = { kind: 'nisso', types: ['hot', 'warm', 'cold', 'shared'], dailyLog: true }

test('nisso source shows tiers and the daily-log tab', async () => {
  const api = mount(NISSO)
  api.memStats.mockResolvedValue({ memories: 6, links: 1, documents: 3, byType: { hot: 1, warm: 2, cold: 3, shared: 0 } as never, lastWriteAt: null, pending: 0 })
  fireEvent.click(await screen.findByRole('radio', { name: 'Nisso memory' }))
  const sum = await screen.findByLabelText('Summary')
  expect(sum).toHaveTextContent('1 fresh')
  expect(sum).toHaveTextContent('3 archive')
  fireEvent.click(screen.getByRole('tab', { name: 'Log' }))
  expect(await screen.findByText('done Stocktaking')).toBeInTheDocument()
  expect(screen.getByText('Nyugodt day')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '2026-12-09' }))
  expect(api.memDailyLog).toHaveBeenLastCalledWith('nisso-default', '2026-12-09')
  expect(localStorage.getItem('nisso.memorySource')).toBe('backend')
})

test('hindsight source unchanged: fact types, no daily-log tab', async () => {
  mount()
  fireEvent.click(await screen.findByRole('radio', { name: 'Hindsight' }))
  expect(await screen.findByLabelText('Summary')).toHaveTextContent('23,386 fact')
  expect(screen.queryByRole('tab', { name: 'Log' })).toBeNull()
})

test('none hides the backend option', async () => {
  const api = mount({ kind: null, types: [], dailyLog: false })
  localStorage.setItem('nisso.memorySource', 'backend')
  await vi.waitFor(() => expect(api.memInfo).toHaveBeenCalled())
  expect(screen.getByRole('radio', { name: 'Notes' })).toHaveAttribute('aria-checked', 'true')
  expect(screen.queryByRole('radio', { name: 'Hindsight' })).toBeNull()
  expect(screen.queryByRole('radio', { name: /memory$/, checked: false })).toBeNull()
})
