import { render, screen } from '@testing-library/react'

// Page 2 fails to render; pages 1 and 3 render.
vi.mock('pdfjs-dist', () => {
  const page = (n: number) => ({
    getViewport: ({ scale }: { scale: number }) => ({ width: 100 * scale, height: 141 * scale }),
    render: () => ({ cancel() {}, promise: n === 2 ? Promise.reject(new Error('bad page')) : Promise.resolve() })
  })
  const doc = { numPages: 3, getPage: async (n: number) => page(n) }
  return { GlobalWorkerOptions: {}, getDocument: () => ({ promise: Promise.resolve(doc), destroy() {} }) }
})

import { PdfView } from './PdfView'

test('a page that fails to render shows a muted placeholder, the others still render', async () => {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 432 })
  HTMLCanvasElement.prototype.getContext = (() => ({})) as never
  render(<PdfView dataUrl="data:application/pdf;base64,JVBERg==" />)
  const note = await screen.findByText('This page cannot be displayed.')
  expect(note.closest('.pdf-page')).toHaveAttribute('aria-label', 'Page 2')
  expect(screen.getAllByText('This page cannot be displayed.')).toHaveLength(1)
  expect(screen.getByLabelText('Page 1').querySelector('canvas')).not.toBeNull()
  expect(screen.getByLabelText('Page 3').querySelector('canvas')).not.toBeNull()
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth
})
