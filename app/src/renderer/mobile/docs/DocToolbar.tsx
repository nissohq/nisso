// The phone's document toolbar, above the keyboard, and the editing commands behind it. The same command names are
// what the iPhone app's native toolbar sends to the embedded editor (`window.nissoDoc.run`), so both write alike.
import { useState, type ReactNode } from 'react'
import { Bold, GripVertical, Heading, ImagePlus, Italic, Link, List, ListChecks, Plus, Quote, Redo2, Undo2, X } from 'lucide-react'
import { selectedRect } from '@milkdown/kit/prose/tables'
import { nextHeading, TABLE_ACTIONS as DOC_TABLE_ACTIONS } from '../../../shared/docs'
import { redo, redoDepth, undo, undoDepth } from '@milkdown/kit/prose/history'
import type { Node as PMNode } from '@milkdown/kit/prose/model'
import type { EditorView } from '@milkdown/kit/prose/view'
import { MicButton } from '../../dictation/MicButton'
import { DocEngine, SLASH_ITEMS, type BlockKind } from '../../docs/engine'
import { useT } from '../../i18n/I18nProvider'
import { BlockSheet } from './BlockSheet'
import { TableBar } from './TableBar'

/** What the toolbar shows as pressed or possible. `marks` uses the command names (bold, heading2, check, …). */
export interface ToolState {
  marks: string[]
  inTable: boolean
  /** The cursor is in the table's header row (no row goes above it, and it is not deleted alone). */
  tableHead: boolean
  /** The cursor's block is the first / the last one (it cannot move further). */
  first: boolean
  last: boolean
  canUndo: boolean
  canRedo: boolean
}

export const NO_TOOLS: ToolState = { marks: [], inTable: false, tableHead: false, first: true, last: true, canUndo: false, canRedo: false }

const MARKS: Record<string, string> = { strong: 'bold', emphasis: 'italic', inlineCode: 'code', link: 'link' }

/** The marks and block at the cursor, and what undo/redo can do. */
export function toolState(view: EditorView | null): ToolState {
  if (!view) return NO_TOOLS
  const { state } = view
  const { from, to, empty, $from } = state.selection
  const marks = new Set<string>()
  for (const [type, name] of Object.entries(MARKS)) {
    const mark = state.schema.marks[type]
    if (!mark) continue
    const on = empty ? !!mark.isInSet(state.storedMarks ?? $from.marks()) : state.doc.rangeHasMark(from, to, mark)
    if (on) marks.add(name)
  }
  let inTable = false
  let listDone = false
  for (let d = $from.depth; d > 0; d--) {
    const n: PMNode = $from.node(d)
    const type = n.type.name
    if (type === 'heading') marks.add(`heading${n.attrs.level}`)
    else if (type === 'blockquote') marks.add('quote')
    else if (type === 'table') inTable = true
    else if (type === 'list_item' && !listDone) {
      listDone = true
      if (n.attrs.checked != null) marks.add('check')
      else {
        const list = $from.node(d - 1)?.type.name
        marks.add(list === 'ordered_list' ? 'ordered' : 'bullet')
      }
    }
  }
  let tableHead = false
  if (inTable) {
    try {
      tableHead = selectedRect(state).top === 0
    } catch {
      /* not in a cell */
    }
  }
  const index = $from.index(0)
  return {
    marks: [...marks],
    inTable,
    tableHead,
    first: index === 0,
    last: index >= state.doc.childCount - 1,
    canUndo: undoDepth(state) > 0,
    canRedo: redoDepth(state) > 0
  }
}

const BLOCKS = new Set<string>(SLASH_ITEMS.map((i) => i.kind))
export type TableAction = Parameters<DocEngine['table']>[0]
export const TABLE_ACTIONS: TableAction[] = [...DOC_TABLE_ACTIONS]

/** The list item holding the cursor, nearest first. */
function listItemAt(view: EditorView): { pos: number; node: PMNode } | null {
  const $f = view.state.selection.$from
  for (let d = $f.depth; d > 0; d--) {
    const n = $f.node(d)
    if (n.type.name === 'list_item') return { pos: $f.before(d), node: n }
  }
  return null
}

/** A list made here is written with "-" (the "- [ ] " of a to-do), as the / menu shows it; an existing list keeps its own. */
function dashNewList(view: EditorView): void {
  const $f = view.state.selection.$from
  for (let d = $f.depth; d > 0; d--) {
    const n = $f.node(d)
    if (n.type.name !== 'bullet_list') continue
    if (!n.attrs.marker) view.dispatch(view.state.tr.setNodeMarkup($f.before(d), undefined, { ...n.attrs, marker: '-' }))
    return
  }
}

/**
 * An editing command (no saving): bold italic code heading1-3 bullet ordered check quote link:<url> undo redo
 * block:<slash id> table:<action> moveBlock:-1|1 duplicateBlock deleteBlock (the block at the cursor). Returns false for anything it does not know (or 'block:image',
 * which needs a picture first).
 */
export function editCommand(engine: DocEngine | null, cmd: string): boolean {
  const view = engine?.view ?? null
  if (!engine || !view || !engine.isEditable) return false
  const [name, ...rest] = cmd.split(':')
  const arg = rest.join(':')
  const has = (m: string) => toolState(view).marks.includes(m)
  switch (name) {
    case 'bold':
      engine.toggleMark('strong')
      return true
    case 'italic':
      engine.toggleMark('em')
      return true
    case 'code':
      engine.toggleMark('code')
      return true
    case 'heading1':
    case 'heading2':
    case 'heading3':
      engine.applyBlock(has(name) ? 'text' : (`h${name.slice(-1)}` as BlockKind))
      return true
    case 'bullet':
    case 'ordered':
    case 'quote':
      engine.applyBlock(name)
      if (name === 'bullet') dashNewList(view)
      return true
    case 'check': {
      // In a list already: the item gets (or loses) its box; elsewhere the block becomes a to-do.
      const li = listItemAt(view)
      if (!li) {
        engine.applyBlock('todo')
        dashNewList(view)
      } else view.dispatch(view.state.tr.setNodeMarkup(li.pos, undefined, { ...li.node.attrs, checked: li.node.attrs.checked == null ? false : null }))
      return true
    }
    case 'link':
      engine.setLink(arg.trim())
      return true
    case 'undo':
      undo(view.state, view.dispatch)
      return true
    case 'redo':
      redo(view.state, view.dispatch)
      return true
    case 'block':
      if (!BLOCKS.has(arg) || arg === 'image') return false
      engine.applyBlock(arg as BlockKind)
      if (arg === 'bullet' || arg === 'todo') dashNewList(view)
      return true
    case 'table':
      if (!(TABLE_ACTIONS as string[]).includes(arg)) return false
      engine.table(arg as TableAction)
      return true
    case 'moveBlock': {
      const by = Number(arg)
      if (by !== -1 && by !== 1) return false
      engine.moveBlock(view.state.selection.from, by)
      return true
    }
    case 'duplicateBlock':
      engine.duplicateBlock(view.state.selection.from)
      return true
    case 'deleteBlock':
      engine.deleteBlock(view.state.selection.from)
      return true
    default:
      return false
  }
}

export { nextHeading }

export function Tool({ label, on, disabled, text, danger, onPress, children }: { label: string; on?: boolean; disabled?: boolean; text?: boolean; danger?: boolean; onPress(): void; children: ReactNode }) {
  return (
    <button
      type="button"
      className={`m-doc-tool${text ? ' is-text' : ''}${danger ? ' is-danger' : ''}`}
      aria-label={label}
      aria-pressed={on === undefined ? undefined : on}
      disabled={disabled}
      // The editor keeps the focus (and the keyboard stays up).
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPress}
    >
      {children}
    </button>
  )
}

/** The web page's toolbar. `run` takes the command names above; `onPhoto` the picked pictures. */
export function DocToolbar({ tools, run, onPhoto, place, insertDictated }: {
  tools: ToolState
  run(cmd: string): void
  onPhoto(files: File[]): void
  /** The document: dictated text belongs to it. */
  place: string
  insertDictated(text: string): boolean
}) {
  const { t } = useT()
  const [link, setLink] = useState<string | null>(null)
  const [blocks, setBlocks] = useState(false)
  const [block, setBlock] = useState(false)
  const on = (m: string) => tools.marks.includes(m)
  const pick = () => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'image/*'
    input.onchange = () => {
      const files = Array.from(input.files ?? [])
      if (files.length) onPhoto(files)
    }
    input.click()
  }
  if (link !== null)
    return (
      <div className="m-doc-tools is-link" role="toolbar" aria-label={t('docs.phone.tools')}>
        <input
          autoFocus
          className="m-doc-link"
          type="url"
          inputMode="url"
          aria-label={t('docs.phone.link')}
          placeholder={t('docs.editor.linkPlaceholder')}
          value={link}
          onChange={(e) => setLink(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              run(`link:${link}`)
              setLink(null)
            }
            if (e.key === 'Escape') setLink(null)
          }}
        />
        <button type="button" className="m-doc-tool is-text" onClick={() => (run(`link:${link}`), setLink(null))}>
          {t('docs.phone.done')}
        </button>
        <button type="button" className="m-doc-tool" aria-label={t('common.cancel')} onClick={() => setLink(null)}>
          <X size={20} aria-hidden="true" />
        </button>
      </div>
    )
  if (block) return <BlockSheet tools={tools} run={run} onClose={() => setBlock(false)} />
  if (tools.inTable) return <TableBar tools={tools} run={run} />
  return (
    <>
      {blocks && (
        <div className="m-doc-blocks" role="menu" aria-label={t('docs.editor.blocks')}>
          {SLASH_ITEMS.map((it) => (
            <button
              key={it.kind}
              type="button"
              role="menuitem"
              className="m-doc-block"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setBlocks(false)
                if (it.kind === 'image') pick()
                else run(`block:${it.kind}`)
              }}
            >
              <span className="m-doc-block-ico" aria-hidden="true">
                {it.ico}
              </span>
              {t(it.titleKey)}
            </button>
          ))}
        </div>
      )}
      <div className="m-doc-tools" role="toolbar" aria-label={t('docs.phone.tools')}>
        <Tool label={t('docs.editor.bold')} on={on('bold')} onPress={() => run('bold')}>
          <Bold size={20} aria-hidden="true" />
        </Tool>
        <Tool label={t('docs.editor.italic')} on={on('italic')} onPress={() => run('italic')}>
          <Italic size={20} aria-hidden="true" />
        </Tool>
        <Tool label={t('docs.phone.heading')} on={on('heading1') || on('heading2') || on('heading3')} onPress={() => run(nextHeading(tools.marks))}>
          <Heading size={20} aria-hidden="true" />
        </Tool>
        <Tool label={t('docs.block.bullet.title')} on={on('bullet')} onPress={() => run('bullet')}>
          <List size={20} aria-hidden="true" />
        </Tool>
        <Tool label={t('docs.phone.check')} on={on('check')} onPress={() => run('check')}>
          <ListChecks size={20} aria-hidden="true" />
        </Tool>
        <Tool label={t('docs.block.quote.title')} on={on('quote')} onPress={() => run('quote')}>
          <Quote size={20} aria-hidden="true" />
        </Tool>
        <Tool label={t('docs.phone.link')} on={on('link')} onPress={() => setLink('')}>
          <Link size={20} aria-hidden="true" />
        </Tool>
        <Tool label={t('docs.phone.photo')} onPress={pick}>
          <ImagePlus size={20} aria-hidden="true" />
        </Tool>
        <MicButton className="m-doc-tool" place={place} insert={insertDictated} />
        <Tool label={t('docs.page.undo')} disabled={!tools.canUndo} onPress={() => run('undo')}>
          <Undo2 size={20} aria-hidden="true" />
        </Tool>
        <Tool label={t('docs.phone.redo')} disabled={!tools.canRedo} onPress={() => run('redo')}>
          <Redo2 size={20} aria-hidden="true" />
        </Tool>
        <Tool label={t('docs.phone.moreBlocks')} on={blocks} onPress={() => setBlocks(!blocks)}>
          <Plus size={20} aria-hidden="true" />
        </Tool>
        <Tool label={t('docs.phone.block')} onPress={() => (setBlocks(false), setBlock(true))}>
          <GripVertical size={20} aria-hidden="true" />
        </Tool>
      </div>
    </>
  )
}
