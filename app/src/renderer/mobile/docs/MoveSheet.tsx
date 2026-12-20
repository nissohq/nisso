// "Move" on the phone: a folder at a time, from the place the item is in; the Mac moves it (docMove).
import { useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight, CornerLeftUp } from 'lucide-react'
import { within } from '../../../shared/docs'
import type { Place } from '../../../shared/files'
import { baseName, parentOf } from '../../docs/format'
import { useT } from '../../i18n/I18nProvider'
import { errorText } from '../../ui/errorText'

export { placeOf } from '../../../shared/docs'

export function MoveSheet({ paths, place, onMove, onCancel }: { paths: string[]; place: Place; onMove(dest: string): void; onCancel(): void }) {
  const { t } = useT()
  const from = parentOf(paths[0])
  const [dir, setDir] = useState(within(from, place.path) ? from : place.path)
  const [folders, setFolders] = useState<{ path: string; name: string }[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    setFolders(null)
    setError(null)
    window.nisso
      .docsList(dir, false)
      .then((r) => {
        if (!live) return
        if (r.error) setError(errorText(r.error))
        // Not into itself.
        setFolders(r.entries.filter((e) => e.isDir && !e.error && !paths.some((p) => within(e.path, p))).map((e) => ({ path: e.path, name: e.name })))
      })
      .catch((e) => live && (setError(errorText(e)), setFolders([])))
    return () => {
      live = false
    }
  }, [dir]) // eslint-disable-line react-hooks/exhaustive-deps

  const label = dir === place.path ? place.label : baseName(dir)
  const here = paths.every((p) => parentOf(p) === dir)
  return (
    <section className="m-sheet m-doc-sheet" role="dialog" aria-label={t('docs.phone.move')}>
      <header className="m-sheet-head">
        <button type="button" className="m-back" aria-label={t('common.cancel')} onClick={onCancel}>
          <ChevronLeft size={22} strokeWidth={1.9} aria-hidden="true" />
        </button>
        <span className="m-sheet-title">{label}</span>
      </header>
      <div className="m-sheet-body">
        <p className="m-muted m-doc-move-what">{paths.map(baseName).join(', ')}</p>
        <div className="m-more">
          {dir !== place.path && (
            <button type="button" className="m-more-row" onClick={() => setDir(parentOf(dir))}>
              <CornerLeftUp size={18} aria-hidden="true" />
              <span className="m-more-label">{t('docs.phone.upFolder')}</span>
            </button>
          )}
          {folders?.map((f) => (
            <button key={f.path} type="button" className="m-more-row" onClick={() => setDir(f.path)}>
              <span className="m-more-label">{f.name}</span>
              <ChevronRight size={18} aria-hidden="true" />
            </button>
          ))}
          {folders && folders.length === 0 && <p className="m-more-row m-muted">{t('docs.phone.noFolders')}</p>}
          {!folders && <p className="m-more-row m-muted">{t('common.loading')}</p>}
        </div>
        {error && (
          <p className="dc-error" role="alert">
            {error}
          </p>
        )}
        <button type="button" className="m-btn m-btn-primary m-wide" disabled={here} onClick={() => onMove(dir)}>
          {t('docs.phone.moveHere')}
        </button>
      </div>
    </section>
  )
}
