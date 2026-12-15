import type { TFunction } from 'i18next'
import { X } from 'lucide-react'
import { Dialog } from 'radix-ui'
import { useState } from 'react'
import { visibleText, type LeftItem } from '../../shared/projects'
import { useT } from '../i18n/I18nProvider'
import { isMobile } from '../mobile/platform'
import { errorText } from '../ui/errorText'
import { ProjectPicker } from './ProjectPicker'
import { refreshProjects } from './useProjects'
import './projects.css'

export type CountKind = LeftItem['kind'] | 'folder'
const KINDS: readonly CountKind[] = ['session', 'task', 'job', 'app', 'doc']
const COUNT_KEYS: Record<CountKind, string> = {
  session: 'projects.left.session',
  task: 'projects.left.task',
  job: 'projects.left.job',
  app: 'projects.left.app',
  doc: 'projects.left.doc',
  folder: 'projects.left.folder'
}
const KIND_KEYS: Record<LeftItem['kind'], string> = {
  session: 'projects.left.kind.session',
  task: 'projects.left.kind.task',
  job: 'projects.left.kind.job',
  app: 'projects.left.kind.app',
  doc: 'projects.left.kind.doc'
}

/** "3 conversations, 1 scheduled job" */
export const leftText = (items: readonly { kind: CountKind }[], t: TFunction, kinds = KINDS): string =>
  kinds.flatMap((kind) => {
    const count = items.filter((x) => x.kind === kind).length
    return count ? [t(COUNT_KEYS[kind], { count })] : []
  }).join(', ')

/** The choice of a project for what approved proposals could not move. One that is done goes from the list. */
export function LeftDialog({ items, onClose }: { items: readonly LeftItem[]; onClose: () => void }) {
  const { t } = useT()
  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="pd-backdrop" />
        <Dialog.Content className="pd" aria-describedby={undefined}>
          <div className="pd-head">
            <Dialog.Title className="pd-title">{t('projects.left.title')}</Dialog.Title>
            <Dialog.Close type="button" className="pd-x" aria-label={t('common.close')}>
              <X size={16} aria-hidden="true" />
            </Dialog.Close>
          </div>
          <ul className="pj-left-list">
            {items.map((x) => (
              <Row key={`${x.kind}:${x.key}`} item={x} />
            ))}
          </ul>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

function Row({ item }: { item: LeftItem }) {
  const { t } = useT()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const name = item.title === null ? t('projects.left.unread') : visibleText(item.title)
  const run = async (change: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await change()
      await refreshProjects()
    } catch (e) {
      setError(errorText(e) || t('manage.failed'))
    }
    setBusy(false)
  }
  const { kind, key } = item
  const leave = (): Promise<void> => run(() => window.nisso.projectLeaveOut({ kind, key }))
  const put = (id: string): Promise<void> => run(() => (kind === 'doc' ? window.nisso.projectTakeDoc(id, key) : window.nisso.projectLink({ kind, key }, id)))
  return (
    <li aria-label={name} aria-busy={busy}>
      <span className="pj-row-text">
        <span className="pj-row-name">{name}</span>
        <span className="pj-row-sub">{t(KIND_KEYS[item.kind])}</span>
        {error && <span className="pd-error" role="alert">{error}</span>}
      </span>
      <button type="button" className="btn-ghost" disabled={busy} onClick={() => void leave()}>{t('projects.left.leave')}</button>
      {/* Documents are moved on the computer only. */}
      {!(kind === 'doc' && isMobile()) && <ProjectPicker value={null} onChange={(id) => id && void put(id)} />}
    </li>
  )
}
