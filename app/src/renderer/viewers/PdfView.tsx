import { useEffect, useRef, useState } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { useT } from '../i18n/I18nProvider'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

/** `data:application/pdf;base64,…` -> bytes (handed to pdf.js directly: no fetch, no connect-src). */
function bytes(dataUrl: string): Uint8Array {
  const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** One page: a sized placeholder that renders its canvas once it scrolls near the viewport. */
function Page({ doc, n, width, ratio }: { doc: PDFDocumentProxy; n: number; width: number; ratio: number }) {
  const { t } = useT()
  const box = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [visible, setVisible] = useState(false)
  const [failed, setFailed] = useState(false)
  const [height, setHeight] = useState(Math.round(width * ratio))

  useEffect(() => {
    const el = box.current
    if (!el) return
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    const io = new IntersectionObserver((es) => {
      if (es.some((e) => e.isIntersecting)) {
        setVisible(true)
        io.disconnect()
      }
    }, { rootMargin: '600px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [])

  // Renders run one after another on the same canvas (pdf.js refuses two at once; a cancel settles async).
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  useEffect(() => {
    if (!visible || width <= 0) return
    let task: { cancel(): void; promise: Promise<void> } | null = null
    let live = true
    setFailed(false)
    const run = async () => {
      const page = await doc.getPage(n)
      const c = canvas.current
      if (!live || !c) return
      const base = page.getViewport({ scale: 1 })
      const dpr = window.devicePixelRatio || 1
      const vp = page.getViewport({ scale: (width / base.width) * dpr })
      c.width = Math.floor(vp.width)
      c.height = Math.floor(vp.height)
      c.style.width = `${width}px`
      c.style.height = `${Math.floor(vp.height / dpr)}px`
      setHeight(Math.floor(vp.height / dpr))
      task = page.render({ canvas: c, viewport: vp })
      await task.promise
    }
    // A cancelled render (unmount, resize) is not a failure; anything else shows the page placeholder.
    queue.current = queue.current.then(run).catch(() => {
      if (live) setFailed(true)
    })
    return () => {
      live = false
      task?.cancel()
    }
  }, [visible, doc, n, width])

  return (
    <div className="pdf-page" ref={box} style={{ width, height }} aria-label={t('viewers.pdf.page', { n })}>
      {visible && !failed && <canvas ref={canvas} />}
      {failed && <p className="pdf-page-error">{t('viewers.pdf.pageFailed')}</p>}
    </div>
  )
}

/** A PDF with pdf.js: one canvas per page, rendered lazily, fitted to the pane width. */
export function PdfView({ dataUrl }: { dataUrl: string }) {
  const { t } = useT()
  const root = useRef<HTMLDivElement>(null)
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [ratio, setRatio] = useState(1.414)
  const [error, setError] = useState<string | null>(null)
  const [width, setWidth] = useState(0)

  useEffect(() => {
    let live = true
    let destroy: (() => void) | null = null
    void (async () => {
      try {
        const pdfjs = await import('pdfjs-dist')
        if (!live) return
        pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
        // pdf.js 6 has no eval code path (no isEvalSupported option any more): script-src 'self' is enough.
        const task = pdfjs.getDocument({ data: bytes(dataUrl) })
        destroy = () => void task.destroy()
        const d = await task.promise
        const first = (await d.getPage(1)).getViewport({ scale: 1 })
        if (!live) return
        setRatio(first.height / first.width)
        setDoc(d)
      } catch {
        if (live) setError(t('viewers.pdf.failed'))
      }
    })()
    return () => {
      live = false
      destroy?.() // the loading task owns the document and its worker
    }
  }, [dataUrl])

  // Fit width: re-render pages when the pane is resized (rounded to 16px steps, fewer re-renders).
  useEffect(() => {
    const el = root.current
    if (!el) return
    const measure = () => setWidth(Math.max(0, Math.floor((el.clientWidth - 32) / 16) * 16))
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  return (
    <div className="pdf-view" ref={root} data-testid="pdf-view">
      {error ? (
        <p className="viewer-note">{error}</p>
      ) : !doc ? (
        <p className="viewer-note">{t('common.loading')}</p>
      ) : (
        Array.from({ length: doc.numPages }, (_, i) => <Page key={i + 1} doc={doc} n={i + 1} width={width} ratio={ratio} />)
      )}
    </div>
  )
}
