import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { PaneHostProvider, type PaneHost } from '../../shell/PaneHost'
import { AttachmentStrip } from './AttachmentStrip'

const tool = (args: Record<string, unknown>, result?: unknown) => ({ type: 'tool-call', args, result })
const setup = (parts: any[], withHost = true) => {
  const host = { open: vi.fn() } as unknown as PaneHost
  const ui = <AttachmentStrip parts={parts} />
  const r = render(withHost ? <PaneHostProvider value={host}>{ui}</PaneHostProvider> : ui)
  return { host, ...r }
}

describe('AttachmentStrip', () => {
  it('renders a chip for a file path referenced by a tool part and opens a file pane tab', () => {
    const { host } = setup([tool({ path: '/Users/x/report.md' })])
    fireEvent.click(screen.getByRole('button', { name: /report\.md/ }), { metaKey: true })
    expect(host.open).toHaveBeenCalledWith(expect.objectContaining({ kind: 'file', path: '/Users/x/report.md' }), { newColumn: true })
  })
  it('no file references → renders nothing', () => {
    const { container } = setup([tool({ cmd: 'ls' }), { type: 'text' }])
    expect(container).toBeEmptyDOMElement()
  })
  it('no pane host → renders nothing', () => {
    const { container } = setup([tool({ path: '/Users/x/report.md' })], false)
    expect(container).toBeEmptyDOMElement()
  })
  it('deduplicates the same path', () => {
    setup([tool({ path: '/Users/x/a.md' }, 'wrote /Users/x/a.md'), tool({ file_path: '/Users/x/a.md' })])
    expect(screen.getAllByRole('button')).toHaveLength(1)
  })
  it('a disallowed path still routes through the pane open, not re-checked here', () => {
    const readFile = vi.fn()
    ;(window as any).nisso = { readFile }
    const { host } = setup([tool({ path: '~/.ssh/id_rsa.pem'.replace('.pem', '.txt') })])
    fireEvent.click(screen.getByRole('button'))
    expect(host.open).toHaveBeenCalledWith(expect.objectContaining({ kind: 'file', path: '~/.ssh/id_rsa.txt' }), { newColumn: false })
    expect(readFile).not.toHaveBeenCalled()
  })
})
