import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ErrorBoundary } from './ErrorBoundary'

let fail = true
function Boom() {
  if (fail) throw new Error('bumm')
  return <p>fine</p>
}

describe('ErrorBoundary', () => {
  it('shows the muted fallback and remounts the children on Reload', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    fail = true
    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>
    )
    expect(screen.getByText('Something went wrong while displaying this.')).toHaveClass('muted')
    fail = false
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }))
    expect(screen.getByText('fine')).toBeInTheDocument()
    expect(screen.queryByText('Something went wrong while displaying this.')).toBeNull()
    spy.mockRestore()
  })

  it('a new resetKey remounts the children after a crash', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    fail = true
    const { rerender } = render(
      <ErrorBoundary resetKey="a">
        <Boom />
      </ErrorBoundary>
    )
    expect(screen.getByText('Something went wrong while displaying this.')).toBeInTheDocument()
    fail = false
    rerender(
      <ErrorBoundary resetKey="b">
        <Boom />
      </ErrorBoundary>
    )
    expect(screen.getByText('fine')).toBeInTheDocument()
    spy.mockRestore()
  })
})
