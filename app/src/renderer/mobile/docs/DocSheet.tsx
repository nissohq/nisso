// The document's ⋯ on the phone: history, links, rename, icon, cover, share with a bot, move, PDF and delete. Delete asks
// first and says where it goes (the Mac's Trash); the PDF is made by the Mac and handed to the phone's share sheet.
import { useEffect, useRef, useState } from 'react'
import { ChevronRight, FileDown, Share } from 'lucide-react'
import { useT } from '../../i18n/I18nProvider'
import { errorText } from '../../ui/errorText'

export type DocSheetTo = 'history' | 'links' | 'rename' | 'icon' | 'cover' | 'share' | 'move'

/** "Delete X? It goes to the Mac's Trash." with Delete / Cancel. */
export function TrashConfirm({ name, onYes, onNo }: { name: string; onYes(): void; onNo(): void }) {
  const { t } = useT()
  return (
    <div className="m-confirm" role="presentation" onClick={(e) => e.target === e.currentTarget && onNo()}>
      <div className="m-confirm-card" role="alertdialog" aria-modal="true" aria-label={t('docs.phone.delete')}>
        <p>{t('docs.phone.deleteAsk', { name })}</p>
        <div className="m-confirm-actions">
          <button type="button" className="m-btn" onClick={onNo}>
            {t('common.cancel')}
          </button>
          <button type="button" className="m-btn m-btn-danger" onClick={onYes}>
            {t('docs.phone.delete')}
          </button>
        </div>
      </div>
    </div>
  )
}

type Pdf = { s: 'idle' } | { s: 'making' } | { s: 'ready'; file: File; url: string; share: boolean } | { s: 'failed'; error: string }

/** Whether the phone's share sheet takes this file (Web Share API level 2). */
const canShareFile = (file: File): boolean => {
  try {
    return typeof navigator.share === 'function' && typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })
  } catch {
    return false
  }
}

interface Props {
  /** The file's name, for the question before delete. */
  name: string
  writable: boolean
  onOpen(to: DocSheetTo): void
  /** The PDF's bytes, made by the Mac. */
  makePdf(): Promise<Uint8Array>
  pdfName: string
  /** After the yes: to the Mac's Trash (the screen then goes back to the list). */
  onTrash(): Promise<void>
}

export function DocSheet({ name, writable, onOpen, makePdf, pdfName, onTrash }: Props) {
  const { t } = useT()
  const [pdf, setPdf] = useState<Pdf>({ s: 'idle' })
  const [asking, setAsking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const url = useRef<string | null>(null)
  useEffect(
    () => () => {
      if (url.current) URL.revokeObjectURL(url.current)
    },
    []
  )

  const share = async (file: File): Promise<boolean> => {
    try {
      await navigator.share({ files: [file], title: file.name })
      return true
    } catch (e) {
      // Cancelled by the owner: nothing to say. Anything else (the tap is too long ago): the share button stays.
      return (e as { name?: string }).name === 'AbortError'
    }
  }

  const doPdf = async () => {
    if (pdf.s === 'making') return
    setPdf({ s: 'making' })
    let file: File
    try {
      const bytes = await makePdf()
      file = new File([bytes as BlobPart], pdfName, { type: 'application/pdf' })
    } catch (e) {
      setPdf({ s: 'failed', error: errorText(e) })
      return
    }
    if (url.current) URL.revokeObjectURL(url.current)
    url.current = URL.createObjectURL(file)
    const sharable = canShareFile(file)
    if (sharable && (await share(file))) {
      setPdf({ s: 'idle' })
      return
    }
    setPdf({ s: 'ready', file, url: url.current, share: sharable })
  }

  const row = (label: string, to: DocSheetTo, show = true) =>
    show && (
      <button type="button" className="m-more-row" onClick={() => onOpen(to)}>
        <span className="m-more-label">{label}</span>
        <ChevronRight size={18} aria-hidden="true" />
      </button>
    )

  return (
    <>
      <div className="m-more">
        {row(t('docs.panel.history'), 'history')}
        {row(t('docs.panel.links'), 'links')}
        {row(t('docs.menu.rename'), 'rename', writable)}
        {row(t('docs.editor.icon'), 'icon', writable)}
        {row(t('docs.phone.cover'), 'cover', writable)}
        {row(t('docs.share.label'), 'share', writable)}
        {row(t('docs.phone.move'), 'move', writable)}
      </div>
      <div className="m-more">
        <button type="button" className="m-more-row" aria-busy={pdf.s === 'making'} onClick={() => void doPdf()}>
          <FileDown size={18} aria-hidden="true" />
          <span className="m-more-label">{pdf.s === 'making' ? t('docs.phone.pdfMaking') : t('docs.phone.pdf')}</span>
        </button>
        {pdf.s === 'ready' && (
          <div className="m-more-row m-doc-pdf" role="status">
            <span className="m-more-label">{t('docs.phone.pdfReady')}</span>
            {pdf.share && (
              <button type="button" className="m-btn" onClick={() => void share(pdf.file).then((done) => done && setPdf({ s: 'idle' }))}>
                <Share size={16} aria-hidden="true" /> {t('docs.phone.pdfShare')}
              </button>
            )}
            <a className="m-btn m-doc-pdf-link" href={pdf.url} download={pdf.file.name}>
              {t('docs.phone.pdfDownload')}
            </a>
          </div>
        )}
        {writable && (
          <button type="button" className="m-more-row is-danger" onClick={() => setAsking(true)}>
            <span className="m-more-label">{t('docs.phone.delete')}</span>
          </button>
        )}
      </div>
      {pdf.s === 'failed' && (
        <p className="dc-error" role="alert">
          {t('docs.phone.pdfFailed', { error: pdf.error })}
        </p>
      )}
      {error && (
        <p className="dc-error" role="alert">
          {error}
        </p>
      )}
      {asking && (
        <TrashConfirm
          name={name}
          onNo={() => setAsking(false)}
          onYes={() => {
            setAsking(false)
            setError(null)
            onTrash().catch((e) => setError(errorText(e)))
          }}
        />
      )}
    </>
  )
}
