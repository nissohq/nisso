import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { NissoApi } from '../../../shared/ipc'
import { PaneHostProvider, type PaneHost } from '../../shell/PaneHost'
import { MessageImage } from './MessageImage'

const DATA = 'data:image/png;base64,YWJj'
function api(chatImage = vi.fn(async () => DATA)) {
  const a = { chatImage, openExternal: vi.fn(async () => {}) }
  window.nisso = a as unknown as NissoApi
  return a
}

describe('MessageImage', () => {
  it('renders data uri directly', () => {
    const a = api()
    render(<MessageImage url={DATA} profile="default" />)
    expect(screen.getByRole('img')).toHaveAttribute('src', DATA)
    expect(a.chatImage).not.toHaveBeenCalled()
  })

  it('fetches image_path via chatImage', async () => {
    const a = api()
    render(<MessageImage path="/tmp/a.png" profile="p1" />)
    await waitFor(() => expect(screen.getByRole('img')).toHaveAttribute('src', DATA))
    expect(a.chatImage).toHaveBeenCalledWith('/tmp/a.png', 'p1')
  })

  it('remote http image is not auto-loaded', () => {
    const a = api()
    const { container } = render(<MessageImage url="https://x.test/a.png" profile="default" />)
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByRole('link')).toBeInTheDocument()
    expect(a.chatImage).not.toHaveBeenCalled()
  })

  it('broken image renders placeholder, no throw', async () => {
    api(vi.fn(async () => { throw new Error('missing') }))
    render(<MessageImage path="/x.png" profile="default" />)
    expect(await screen.findByLabelText('The image cannot be loaded')).toBeInTheDocument()
    api()
    const { container } = render(<MessageImage url={DATA} profile="default" />)
    fireEvent.error(container.querySelector('img')!)
    expect(await screen.findAllByLabelText('The image cannot be loaded')).not.toHaveLength(0)
  })

  it('click opens image pane tab', async () => {
    api()
    const host = { open: vi.fn() } as unknown as PaneHost
    render(
      <PaneHostProvider value={host}>
        <MessageImage path="/tmp/picture.png" profile="default" />
      </PaneHostProvider>
    )
    fireEvent.click(await screen.findByRole('button', { name: /picture\.png|Open/ }))
    expect(host.open).toHaveBeenCalledWith({ kind: 'image', title: 'picture.png', dataUrl: DATA }, { newColumn: false })
  })
})
