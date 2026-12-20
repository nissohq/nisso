// In a table the phone's toolbar becomes the table's: rows and columns added or deleted at the cursor's cell.
import { Redo2, Undo2 } from 'lucide-react'
import { useT } from '../../i18n/I18nProvider'
import { TABLE_ACTIONS, Tool, type TableAction, type ToolState } from './DocToolbar'

const LABEL: Record<TableAction, string> = {
  rowAbove: 'docs.phone.rowAbove',
  rowBelow: 'docs.phone.rowBelow',
  colLeft: 'docs.phone.colLeft',
  colRight: 'docs.phone.colRight',
  deleteRow: 'docs.phone.deleteRow',
  deleteCol: 'docs.phone.deleteCol',
  deleteTable: 'docs.phone.deleteTable'
}

export function TableBar({ tools, run }: { tools: ToolState; run(cmd: string): void }) {
  const { t } = useT()
  return (
    <div className="m-doc-tools is-table" role="toolbar" aria-label={t('docs.phone.table')}>
      {TABLE_ACTIONS.map((a) => (
        <Tool key={a} label={t(LABEL[a])} text danger={a.startsWith('delete')} disabled={tools.tableHead && (a === 'rowAbove' || a === 'deleteRow')} onPress={() => run(`table:${a}`)}>
          {t(LABEL[a])}
        </Tool>
      ))}
      <Tool label={t('docs.page.undo')} disabled={!tools.canUndo} onPress={() => run('undo')}>
        <Undo2 size={20} aria-hidden="true" />
      </Tool>
      <Tool label={t('docs.phone.redo')} disabled={!tools.canRedo} onPress={() => run('redo')}>
        <Redo2 size={20} aria-hidden="true" />
      </Tool>
    </div>
  )
}
