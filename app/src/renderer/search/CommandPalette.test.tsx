import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NavProvider, type Nav } from '../shell/Nav'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'
import { QuickSearchHost } from './CommandPalette'

function setup() {
  const nav: Nav = { route: 'home', navigate: vi.fn(), openSession: vi.fn(), openBot: vi.fn(), openFile: vi.fn(), consumeReveal: vi.fn() }
  const host: PaneHost = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
  ;(window as any).nisso = {
    botProfiles: vi.fn(async () => [{ name: 'mira', displayName: 'Mira' }]),
    cronJobs: vi.fn(async () => []),
    boards: vi.fn(async () => []),
    board: vi.fn(),
    sessions: vi.fn(async () => []),
    searchFiles: vi.fn(async () => [])
  }
  render(
    <PaneHostProvider value={host}>
      <NavProvider value={nav}>
        <button>outside</button>
        <QuickSearchHost />
      </NavProvider>
    </PaneHostProvider>
  )
  return { nav, host }
}
const cmdK = () => fireEvent.keyDown(window, { key: 'k', metaKey: true })

describe('CommandPalette', () => {
  beforeEach(() => {
    ;(window as any).__NISSO_MOBILE__ = undefined
  })
  afterEach(() => {
    delete (window as any).nisso
  })

  it('Cmd+K opens, Esc closes and focus returns', async () => {
    setup()
    const outside = screen.getByText('outside')
    outside.focus()
    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () => cmdK())
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByText('↑↓ move · Enter open · Esc close')).toBeInTheDocument()
    await act(async () => {
      fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' })
      await new Promise((r) => setTimeout(r, 5))
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(outside).toHaveFocus()
  })

  it('does nothing on mobile', async () => {
    ;(window as any).__NISSO_MOBILE__ = true
    setup()
    await act(async () => cmdK())
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('arrows move the selection, Enter navigates', async () => {
    const { nav } = setup()
    await act(async () => cmdK())
    const input = screen.getByRole('combobox')
    await act(async () => {
      fireEvent.change(input, { target: { value: 'a' } })
    })
    const opts = screen.getAllByRole('option')
    expect(opts[0]).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(screen.getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    expect(screen.getAllByRole('option')[0]).toHaveAttribute('aria-selected', 'true')
    const first = screen.getAllByRole('option')[0].textContent!
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(nav.navigate).toHaveBeenCalledTimes(1)
    expect(first.length).toBeGreaterThan(0)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('Cmd+Enter opens a file on the Documents page too', async () => {
    const { host, nav } = setup()
    ;(window as any).nisso.searchFiles = vi.fn(async () => [{ path: '/a/plan.md', name: 'plan.md' }])
    await act(async () => cmdK())
    const input = screen.getByRole('combobox')
    await act(async () => {
      fireEvent.change(input, { target: { value: 'plan' } })
      await new Promise((r) => setTimeout(r, 260))
    })
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true })
    expect(nav.openFile).toHaveBeenCalledWith('/a/plan.md')
    expect(host.open).not.toHaveBeenCalled()
  })

  it('empty search shows the last 8 opened items', async () => {
    const { nav } = setup()
    for (let i = 0; i < 10; i++) {
      await act(async () => cmdK())
      const input = screen.getByRole('combobox')
      await act(async () => {
        fireEvent.change(input, { target: { value: i % 2 ? 'bot' : 'hom' } })
      })
      fireEvent.keyDown(input, { key: 'Enter' })
    }
    expect(nav.navigate).toHaveBeenCalled()
    await act(async () => cmdK())
    expect(screen.getByText('Recent')).toBeInTheDocument()
    expect(screen.getAllByRole('option').length).toBeLessThanOrEqual(8)
    expect(screen.getAllByRole('option').length).toBeGreaterThanOrEqual(1)
  })
})

describe('Cmd+K key rules', () => {
  afterEach(() => {
    delete (window as any).nisso
    document.body.innerHTML = ''
  })
  it('Ctrl+K never opens; Cmd+K in a text input opens', async () => {
    setup()
    await act(async () => void fireEvent.keyDown(window, { key: 'k', ctrlKey: true }))
    expect(screen.queryByRole('dialog')).toBeNull()
    const input = document.createElement('input')
    document.body.appendChild(input)
    await act(async () => void fireEvent.keyDown(input, { key: 'k', metaKey: true }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })
})
