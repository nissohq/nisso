// A block's ⋯ on the phone: what the mouse does on the desktop (drag, the handle's menu). It acts on the block holding
// the cursor and sits where the toolbar was, so the keyboard stays up.
import { useState, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, ChevronLeft, Copy, Shapes, Trash2, X } from 'lucide-react'
import { SLASH_ITEMS, type BlockKind } from '../../docs/engine'
import { useT } from '../../i18n/I18nProvider'
import type { ToolState } from './DocToolbar'

/** The types a block can be turned into here (a table, a picture or a divider is a block of its own). */
const TYPES: BlockKind[] = ['text', 'h1', 'h2', 'h3', 'bullet', 'ordered', 'todo', 'quote', 'code']

export function BlockSheet({ tools, run, onClose }: { tools: ToolState; run(cmd: string): void; onClose(): void }) {
  const { t } = useT()
  const [types, setTypes] = useState(false)
  const keep = (e: { preventDefault(): void }) => e.preventDefault()
  const item = (key: string, label: string, icon: ReactNode, onPress: () => void, o: { disabled?: boolean; danger?: boolean } = {}) => (
    <button key={key} type="button" role="menuitem" className={`m-doc-block${o.danger ? ' is-danger' : ''}`} disabled={o.disabled} onMouseDown={keep} onClick={onPress}>
      <span className="m-doc-block-ico" aria-hidden="true">
        {icon}
      </span>
      {label}
    </button>
  )
  return (
    <div className="m-doc-blocksheet" role="menu" aria-label={t('docs.phone.block')}>
      <div className="m-doc-blocksheet-head">
        {types ? (
          <button type="button" className="m-doc-tool" aria-label={t('mobile.back')} onMouseDown={keep} onClick={() => setTypes(false)}>
            <ChevronLeft size={20} aria-hidden="true" />
          </button>
        ) : null}
        <b>{types ? t('docs.phone.changeType') : t('docs.phone.block')}</b>
        <button type="button" className="m-doc-tool" aria-label={t('common.close')} onMouseDown={keep} onClick={onClose}>
          <X size={20} aria-hidden="true" />
        </button>
      </div>
      <div className="m-doc-blocks">
        {types
          ? SLASH_ITEMS.filter((i) => TYPES.includes(i.kind)).map((i) => item(i.kind, t(i.titleKey), i.ico, () => (run(`block:${i.kind}`), onClose())))
          : [
              item('up', t('docs.phone.moveUp'), <ArrowUp size={18} />, () => run('moveBlock:-1'), { disabled: tools.first }),
              item('down', t('docs.phone.moveDown'), <ArrowDown size={18} />, () => run('moveBlock:1'), { disabled: tools.last }),
              item('type', t('docs.phone.changeType'), <Shapes size={18} />, () => setTypes(true)),
              item('dup', t('docs.phone.duplicate'), <Copy size={18} />, () => (run('duplicateBlock'), onClose())),
              item('del', t('docs.phone.deleteBlock'), <Trash2 size={18} />, () => (run('deleteBlock'), onClose()), { danger: true })
            ]}
      </div>
    </div>
  )
}
