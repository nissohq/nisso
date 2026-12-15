import { ChevronDown, X } from 'lucide-react'
import { Dialog } from 'radix-ui'
import { useState, type FormEvent } from 'react'
import { useBotNames, useBots } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'
import './projects.css'

/** A new task on the board of the project. */
export function NewTaskDialog({ projectId, onClose, onMade }: { projectId: string; onClose: () => void; onMade: () => void }) {
  const { t } = useT()
  const bots = useBots()
  const nameOf = useBotNames()
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [bot, setBot] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const save = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    if (busy || !title.trim()) return
    setBusy(true)
    setError('')
    try {
      await window.nisso.projectTaskCreate(projectId, { title: title.trim(), ...(body.trim() ? { body: body.trim() } : {}), ...(bot ? { assignee: bot } : {}) })
      onMade()
      onClose()
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }
  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="pd-backdrop" />
        {/* A click beside it must not throw away what was written. */}
        <Dialog.Content className="pd pd-narrow" aria-describedby={undefined} onInteractOutside={(e) => (title || body) && e.preventDefault()}>
          <form className="pd-form" onSubmit={(e) => void save(e)}>
            <div className="pd-head">
              <Dialog.Title className="pd-title">{t('projects.make.task')}</Dialog.Title>
              <Dialog.Close type="button" className="pd-x" aria-label={t('common.close')}>
                <X size={16} aria-hidden="true" />
              </Dialog.Close>
            </div>
            <div className="pd-body">
              <label className="pd-field">
                <span className="pd-label">{t('projects.task.title')}</span>
                <input className="pd-input" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} />
              </label>
              <label className="pd-field">
                <span className="pd-label">{t('projects.task.body')}</span>
                <textarea className="pd-input pd-text" value={body} onChange={(e) => setBody(e.target.value)} />
              </label>
              <div className="pd-field">
                <label className="pd-label" htmlFor="pj-task-bot">{t('projects.task.bot')}</label>
                <span className="pd-input pd-boxed">
                  <select id="pj-task-bot" value={bot} onChange={(e) => setBot(e.target.value)}>
                    <option value="">{t('projects.task.nobody')}</option>
                    {bots.map((b) => (
                      <option key={b.name} value={b.name}>{nameOf(b.name)}</option>
                    ))}
                  </select>
                  <ChevronDown size={13} strokeWidth={1.8} aria-hidden="true" />
                </span>
              </div>
              {error && <p className="pd-error" role="alert">{error}</p>}
            </div>
            <div className="pd-foot">
              <Dialog.Close type="button" className="pd-btn">{t('common.cancel')}</Dialog.Close>
              <button type="submit" className="pd-btn pd-save" disabled={busy || !title.trim()}>{t('projects.dialog.create')}</button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
