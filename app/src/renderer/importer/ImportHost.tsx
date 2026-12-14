import { useEffect, useRef } from 'react'
import { X } from 'lucide-react'
import { Dialog } from 'radix-ui'
import { ImportPanel } from './ImportPanel'
import { ImportProgress } from './ImportProgress'
import { ImportResultView } from './ImportResultView'
import { closeImport, isActive, openImport, useImport } from './importStore'
import { useWords } from './useWords'
import './importer.css'

/** The import's dialog over the app or the wizard: the choice, or the result. Opened from Settings, from the line of a
 * run and from the notification. */
export function ImportHost() {
  const { t } = useWords()
  const v = useImport()
  useEffect(() => window.nisso?.onOpenImport?.(() => openImport('result')), [])
  const content = useRef<HTMLDivElement>(null)
  if (!v.dialog) return null
  // Reading starts at the title, not at the close button.
  const focusContent = (e: Event) => {
    e.preventDefault()
    content.current?.focus()
  }
  // In the question of Stop, Escape answers that and no more.
  const onEscape = (e: KeyboardEvent) => {
    if (document.activeElement?.closest('.confirm-row')) e.preventDefault()
  }
  const isResult = v.dialog === 'result'
  return (
    <Dialog.Root open onOpenChange={(isOpen) => !isOpen && closeImport()}>
      <Dialog.Portal>
        <Dialog.Overlay className="imp-backdrop" />
        <Dialog.Content className="imp-dialog" aria-describedby={undefined} ref={content} onOpenAutoFocus={focusContent} onEscapeKeyDown={onEscape}>
          <div className="imp-dialog-head">
            <Dialog.Title className="imp-dialog-title">{t(isResult ? 'importer.dialog.result' : 'importer.dialog.title')}</Dialog.Title>
            <Dialog.Close className="imp-fold" aria-label={t('common.close')}>
              <X size={16} aria-hidden="true" />
            </Dialog.Close>
          </div>
          <div className="imp-dialog-body">
            {isResult ? (
              <>
                <ImportProgress isQuiet hasResultLink={false} />
                <ImportResultView result={v.run?.result ?? null} running={isActive(v.run)} />
              </>
            ) : (
              <ImportPanel canPick onStarted={() => undefined} />
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
