import { act, fireEvent, render, screen } from '@testing-library/react'
import { tabRenderers } from '../pane/renderers'
import { SheetsProvider, SheetStack, useSheets, type Sheets } from './Sheet'

vi.mock('../pane/renderers', () => ({
  tabRenderers: {
    url: vi.fn((tab: { url: string }) => <p>URL {tab.url}</p>),
    snippet: vi.fn(() => <p>snippet</p>)
  }
}))


let sheets!: Sheets
function Probe() {
  sheets = useSheets()
  return null
}
function Harness({ tab = 'inbox' }: { tab?: string }) {
  return (
    <SheetsProvider tabKey={tab} rootLabel="Needs you" items={[]}>
      <Probe />
      <SheetStack />
    </SheetsProvider>
  )
}
const url = (n: number) => ({ kind: 'url' as const, url: `https://x/${n}`, title: `Lap ${n}` })
const tick = () => act(() => new Promise<void>((r) => setTimeout(r, 20)))

beforeEach(() => {
  window.history.replaceState(null, '', '#/inbox')
})

describe('sheet stack', () => {
  it('open renders the tab full screen with its title and parent label', () => {
    render(<Harness />)
    act(() => sheets.open(url(1)))
    expect(screen.getByText('URL https://x/1')).toBeInTheDocument()
    expect(screen.getByText('Lap 1', { selector: '.m-sheet-title' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Needs you/ })).toBeInTheDocument()
    expect(window.location.hash).toBe('#/inbox')
    expect(window.history.state).toEqual({ mSheet: 1 })
  })

  it('back pops the sheet through popstate', async () => {
    render(<Harness />)
    act(() => sheets.open(url(1)))
    fireEvent.click(screen.getByRole('button', { name: /Needs you/ }))
    await tick()
    expect(screen.queryByText('URL https://x/1')).toBeNull()
    expect(sheets.depth).toBe(0)
  })

  it('two opens then one history.back leaves one sheet, labelled by the sheet below', async () => {
    render(<Harness />)
    act(() => sheets.open(url(1)))
    act(() => sheets.open(url(2)))
    expect(screen.getByRole('button', { name: /Lap 1/ })).toBeInTheDocument()
    act(() => window.history.back())
    await tick()
    expect(sheets.depth).toBe(1)
    expect(screen.getByText('URL https://x/1')).toBeInTheDocument()
  })

  it('switching to another tab clears the stack', () => {
    const { rerender } = render(<Harness />)
    act(() => sheets.open(url(1)))
    rerender(<Harness tab="chat" />)
    expect(sheets.depth).toBe(0)
    expect(screen.queryByText('URL https://x/1')).toBeNull()
  })

  it('a renderer that throws shows the fallback and keeps the shell alive', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const swallow = (e: ErrorEvent): void => e.preventDefault()
    window.addEventListener('error', swallow)
    ;(tabRenderers.snippet as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('boom')
    })
    render(<Harness />)
    act(() => sheets.open({ kind: 'snippet', code: 'x', title: 'Code' }))
    expect(screen.getByText('Something went wrong while displaying this.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Needs you/ })).toBeInTheDocument()
    spy.mockRestore()
    window.removeEventListener('error', swallow)
  })

  it('a stale sheet entry from before a reload is forgotten, so one back closes the next sheet', async () => {
    window.history.replaceState({ mSheet: 1 }, '')
    render(<Harness />)
    expect(window.history.state).toBeNull()
    act(() => sheets.open(url(1)))
    act(() => window.history.back())
    await tick()
    expect(sheets.depth).toBe(0)
    expect(window.history.state).toBeNull()
  })

  it('back after navigation cleared the stack skips the dead sheet entries', async () => {
    const { rerender } = render(<Harness />)
    const before = window.location.hash
    act(() => sheets.open(url(1)))
    act(() => sheets.open(url(2)))
    act(() => {
      window.location.hash = '#/chat'
    })
    rerender(<Harness tab="chat" />)
    expect(sheets.depth).toBe(0)
    act(() => window.history.back())
    await tick()
    await tick()
    expect(window.location.hash).toBe(before)
    expect(window.history.state).toBeNull()
    expect(sheets.depth).toBe(0)
  })
})
