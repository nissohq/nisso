// The document editor engine: Milkdown (ProseMirror + remark) with commonmark + GFM, loaded block by block so that
// every block the user does not touch is written back byte-for-byte (blocks.ts), and unknown syntax is shown as a
// raw markdown block instead of being converted.
import type { TFunction } from 'i18next'
import { commandsCtx, Editor, editorViewCtx, editorViewOptionsCtx, parserCtx, rootCtx, schemaCtx, serializerCtx } from '@milkdown/kit/core'
import { history } from '@milkdown/kit/plugin/history'
import { clipboard } from '@milkdown/kit/plugin/clipboard'
import {
  commonmark,
  createCodeBlockCommand,
  insertHrCommand,
  toggleEmphasisCommand,
  toggleInlineCodeCommand,
  toggleStrongCommand,
  turnIntoTextCommand,
  wrapInBlockquoteCommand,
  wrapInBulletListCommand,
  wrapInHeadingCommand,
  wrapInOrderedListCommand
} from '@milkdown/kit/preset/commonmark'
import { addColAfterCommand, addColBeforeCommand, addRowAfterCommand, addRowBeforeCommand, gfm, insertTableCommand } from '@milkdown/kit/preset/gfm'
import type { Node as PMNode, Schema } from '@milkdown/kit/prose/model'
import { closeHistory } from '@milkdown/kit/prose/history'
import { deleteColumn, deleteRow, deleteTable, isInTable, selectedRect } from '@milkdown/kit/prose/tables'
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection, type EditorState, type Transaction } from '@milkdown/kit/prose/state'
import { Decoration, DecorationSet, type EditorView, type NodeView } from '@milkdown/kit/prose/view'
import { $node, $prose } from '@milkdown/kit/utils'
import { spaced } from '../dictation/field'
import { assemble, assembleAnyOrder, splitBody, type SplitBody } from './blocks'

export interface SlashState {
  query: string
  /** Document range of the "/query" text. */
  from: number
  to: number
  left: number
  top: number
}

export interface SelectionBox {
  left: number
  top: number
  bottom: number
}

export interface HoverBlock {
  pos: number
  top: number
  left: number
}

export interface EngineOptions {
  onChange(): void
  onSlash(s: SlashState | null): void
  /** The slash menu consumes these keys while open; return true when handled. */
  onSlashKey(key: string): boolean
  onSelection(s: SelectionBox | null): void
  onHover(h: HoverBlock | null): void
  resolveImage(src: string): Promise<string | null>
  onImageFiles(files: File[], pos: number | null): void
  placeholder: string
  /** Caption of a picture saved next to the document ("saved at: path"); defaults to the bare path. */
  imageLocation?(src: string): string
}

const LOAD = 'docs-load'
const changedKey = new PluginKey<DecorationSet>('doc-changed')

// A block the editor cannot round-trip: shown and edited as raw markdown, written back as text.
const rawNode = $node('md_raw', () => ({
  group: 'block',
  content: 'text*',
  marks: '',
  code: true,
  defining: true,
  parseDOM: [{ tag: 'pre[data-md-raw]', preserveWhitespace: 'full' as const }],
  toDOM: () => ['pre', { 'data-md-raw': '', class: 'doc-raw', spellcheck: 'false' }, 0] as const,
  parseMarkdown: { match: () => false, runner: () => undefined },
  toMarkdown: {
    match: (n: PMNode) => n.type.name === 'md_raw',
    runner: (state: { addNode(t: string, c?: unknown, v?: string): unknown }, node: PMNode) => {
      state.addNode('html', undefined, node.textContent)
    }
  }
}))

const EMOJI_LEAD = /^(\p{Extended_Pictographic}️?)\s/u

function blockDecorations(doc: PMNode, placeholder: string, view: EditorView | null): Decoration[] {
  const out: Decoration[] = []
  doc.forEach((node, pos) => {
    if (node.type.name === 'blockquote') {
      const first = node.firstChild
      const m = first ? EMOJI_LEAD.exec(first.textContent) : null
      if (m) {
        out.push(Decoration.node(pos, pos + node.nodeSize, { class: 'doc-callout' }))
        const start = pos + 2
        out.push(Decoration.inline(start, start + m[1].length, { class: 'doc-callout-ico' }))
      }
    }
  })
  // Placeholder on the empty paragraph holding the cursor.
  const sel = view?.state.selection
  if (sel && sel.empty) {
    const $f = sel.$from
    const p = $f.parent
    if (p.type.name === 'paragraph' && p.content.size === 0 && $f.depth === 1) out.push(Decoration.node($f.before(), $f.after(), { class: 'doc-empty', 'data-placeholder': placeholder }))
  }
  return out
}

function slashAt(state: EditorState): { query: string; from: number; to: number } | null {
  const sel = state.selection
  if (!(sel instanceof TextSelection) || !sel.empty) return null
  const $f = sel.$from
  if ($f.parent.type.name !== 'paragraph') return null
  const text = $f.parent.textContent
  const m = /^\/([^\s/]{0,24})$/.exec(text)
  if (!m || $f.parentOffset !== text.length) return null
  return { query: m[1], from: $f.start(), to: $f.end() }
}

class ImageView implements NodeView {
  dom: HTMLElement
  private img: HTMLImageElement
  private cap: HTMLElement
  constructor(
    private node: PMNode,
    private resolve: (src: string) => Promise<string | null>,
    private location: (src: string) => string = (src) => src
  ) {
    this.dom = document.createElement('span')
    this.dom.className = 'doc-img'
    this.img = document.createElement('img')
    this.img.alt = node.attrs.alt ?? ''
    this.img.draggable = false
    this.cap = document.createElement('span')
    this.cap.className = 'doc-img-cap'
    this.dom.append(this.img, this.cap)
    this.render()
  }
  private render(): void {
    const src = String(this.node.attrs.src ?? '')
    const alt = String(this.node.attrs.alt ?? '')
    this.cap.textContent = [alt, src && !/^(https?:|data:)/.test(src) ? this.location(src) : ''].filter(Boolean).join(' · ')
    if (/^(https?:|data:)/.test(src)) this.img.src = src
    else
      void this.resolve(src).then((url) => {
        if (url) this.img.src = url
        else this.dom.classList.add('is-missing')
      })
  }
  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false
    const same = node.attrs.src === this.node.attrs.src && node.attrs.alt === this.node.attrs.alt
    this.node = node
    if (!same) this.render()
    return true
  }
  ignoreMutation(): boolean {
    return true
  }
}

/** Width of the checkbox gutter and height of the first line, in px (docs.css: 26px padding, the box 5..21px). */
const TASK_BOX = { width: 24, height: 26 }

/** The task list item whose checkbox is under the pointer, or null. Its box is a pseudo element, so the press lands on
 * the item itself. */
function taskBoxAt(ev: MouseEvent): HTMLElement | null {
  const li = ev.target instanceof HTMLElement ? ev.target.closest<HTMLElement>("li[data-item-type='task']") : null
  if (!li) return null
  const r = li.getBoundingClientRect()
  return ev.clientX - r.left < TASK_BOX.width && ev.clientY - r.top < TASK_BOX.height ? li : null
}

export class DocEngine {
  private editor: Editor | null = null
  private split: SplitBody = splitBody('')
  private loaded: PMNode[] = []
  private ready: Promise<void>
  private dead = false
  private editable = true
  /** A block was moved or duplicated by a command: the save matches blocks wherever they now stand. */
  private shuffled = false

  constructor(
    private readonly root: HTMLElement,
    private readonly o: EngineOptions
  ) {
    this.ready = this.init()
  }

  private async init(): Promise<void> {
    const o = this.o
    const self = this
    const ui = $prose(
      () =>
        new Plugin({
          key: new PluginKey('doc-ui'),
          state: {
            init: () => DecorationSet.empty,
            apply: (tr, set: DecorationSet) => {
              const meta = tr.getMeta(changedKey) as DecorationSet | 'clear' | undefined
              if (meta === 'clear') return DecorationSet.empty
              if (meta) return meta
              return set.map(tr.mapping, tr.doc)
            }
          },
          props: {
            decorations(state) {
              const changed = (this as Plugin<DecorationSet>).getState(state) ?? DecorationSet.empty
              return changed.add(state.doc, blockDecorations(state.doc, o.placeholder, self.view))
            },
            handleKeyDown(_view, ev) {
              if (slashAt(_view.state) && ['ArrowDown', 'ArrowUp', 'Enter', 'Escape', 'Tab'].includes(ev.key)) return o.onSlashKey(ev.key)
              return false
            },
            handlePaste(view, ev) {
              const files = Array.from(ev.clipboardData?.files ?? []).filter((f) => f.type.startsWith('image/'))
              if (!files.length) return false
              o.onImageFiles(files, view.state.selection.from)
              return true
            },
            handleDrop(view, ev) {
              const files = Array.from((ev as DragEvent).dataTransfer?.files ?? []).filter((f) => f.type.startsWith('image/'))
              if (!files.length) return false
              const at = view.posAtCoords({ left: (ev as DragEvent).clientX, top: (ev as DragEvent).clientY })
              o.onImageFiles(files, at?.pos ?? null)
              return true
            },
            handleDOMEvents: {
              // Task checkbox: the box is drawn in the list item's left gutter. On the press itself, from the element under
              // it: ProseMirror's own click hooks skip a quick second click and any click it reads as a drag.
              mousedown(view, ev) {
                if (ev.button !== 0 || ev.ctrlKey || !view.editable) return false
                const li = taskBoxAt(ev)
                if (!li) return false
                const pos = view.posAtDOM(li, 0) - 1
                const node = pos >= 0 ? view.state.doc.nodeAt(pos) : null
                if (node?.type.name !== 'list_item' || node.attrs.checked == null) return false
                ev.preventDefault()
                view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, checked: !node.attrs.checked }))
                return true
              },
              mousemove(view, ev) {
                const h = self.blockAt(view, ev.clientX, ev.clientY)
                o.onHover(h)
                return false
              }
            }
          },
          view: () => ({
            update(view, prev) {
              const s = slashAt(view.state)
              if (s) {
                const c = view.coordsAtPos(s.from)
                o.onSlash({ ...s, left: c.left, top: c.bottom })
              } else o.onSlash(null)
              const sel = view.state.selection
              if (sel instanceof TextSelection && !sel.empty && view.hasFocus()) {
                const a = view.coordsAtPos(sel.from)
                const b = view.coordsAtPos(sel.to)
                o.onSelection({ left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), bottom: Math.max(a.bottom, b.bottom) })
              } else o.onSelection(null)
              if (!prev.doc.eq(view.state.doc)) void 0
            }
          })
        })
    )
    const editor = Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, this.root)
        ctx.update(editorViewOptionsCtx, (prev) => ({
          ...prev,
          attributes: { class: 'doc-prose', spellcheck: 'true' },
          editable: () => self.editable,
          nodeViews: { image: (node) => new ImageView(node, o.resolveImage, o.imageLocation) },
          dispatchTransaction(this: EditorView, tr: Transaction) {
            const view = this
            view.updateState(view.state.apply(tr))
            if (tr.docChanged && !tr.getMeta(LOAD)) o.onChange()
          }
        }))
      })
      .use(commonmark)
      .use(gfm)
      .use(history)
      .use(clipboard)
      .use(rawNode)
      .use(ui)
    this.editor = await editor.create()
    if (this.dead) void this.editor.destroy()
  }

  get view(): EditorView | null {
    if (!this.editor || this.dead) return null
    try {
      return this.editor.ctx.get(editorViewCtx)
    } catch {
      return null
    }
  }

  private get schema(): Schema {
    return this.editor!.ctx.get(schemaCtx)
  }

  private blockAt(view: EditorView, x: number, y: number): HoverBlock | null {
    const box = view.dom.getBoundingClientRect()
    const at = view.posAtCoords({ left: Math.max(box.left + 4, Math.min(x, box.right - 4)), top: y })
    if (!at) return null
    const $p = view.state.doc.resolve(at.pos)
    const pos = $p.depth > 0 ? $p.before(1) : at.inside >= 0 ? at.inside : -1
    if (pos < 0) return null
    const dom = view.nodeDOM(pos) as HTMLElement | null
    if (!dom || !dom.getBoundingClientRect) return null
    const r = dom.getBoundingClientRect()
    return { pos, top: r.top, left: box.left }
  }

  /** Loads a markdown body (no front matter, no title). Not an undo step. */
  async load(body: string): Promise<void> {
    await this.ready
    const view = this.view
    if (!view) return
    const parse = this.editor!.ctx.get(parserCtx)
    const schema = this.schema
    this.split = splitBody(body)
    const raw = schema.nodes.md_raw
    const nodes = this.split.blocks.map((b) => {
      if (b.supported) {
        try {
          const d = parse(b.src)
          if (d && d.childCount === 1) return d.firstChild!
        } catch {
          /* falls back to raw */
        }
      }
      return raw.create(null, b.src ? schema.text(b.src) : null)
    })
    const content = nodes.length ? nodes : [schema.nodes.paragraph.create()]
    const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, content).setMeta(LOAD, true).setMeta('addToHistory', false)
    tr.setMeta(changedKey, 'clear')
    view.dispatch(tr)
    this.shuffled = false
    this.loaded = []
    view.state.doc.forEach((n) => this.loaded.push(n))
    if (!nodes.length) this.loaded = []
  }

  /** The body as markdown: unchanged blocks verbatim, edited ones serialised. */
  markdown(): string {
    const view = this.view
    if (!view) return (this.split.bom ?? '') + (this.split.blocks.length ? '' : this.split.trail)
    const ser = this.editor!.ctx.get(serializerCtx)
    const schema = this.schema
    const cur: PMNode[] = []
    view.state.doc.forEach((n) => {
      // An empty line is written only when the document had it.
      if (n.type.name === 'paragraph' && n.content.size === 0 && !this.loaded.includes(n)) return
      cur.push(n)
    })
    return (this.shuffled ? assembleAnyOrder : assemble)(this.split, this.loaded, cur, (a, b) => a === b || a.eq(b), (n) => ser(schema.topNodeType.create(null, [n])))
  }

  /** Highlights the blocks whose source is not in `before` (a bot's change); `badge` builds the "edited by <bot>" line. */
  highlightChanged(before: string, badge: () => HTMLElement): number {
    const view = this.view
    if (!view) return 0
    const old = new Set(splitBody(before).blocks.map((b) => b.src))
    const decos: Decoration[] = []
    let i = 0
    let first = -1
    view.state.doc.forEach((node, pos) => {
      const src = this.split.blocks[i]?.src
      i++
      if (src === undefined || old.has(src)) return
      decos.push(Decoration.node(pos, pos + node.nodeSize, { class: 'doc-changed' }))
      if (first < 0) first = pos + node.nodeSize - 1
    })
    if (first >= 0) decos.push(Decoration.widget(first, badge, { side: 1, key: `by-${Date.now()}`, ignoreSelection: true }))
    view.dispatch(view.state.tr.setMeta(changedKey, DecorationSet.create(view.state.doc, decos)).setMeta(LOAD, true))
    return decos.length
  }

  clearHighlight(): void {
    const view = this.view
    if (view) view.dispatch(view.state.tr.setMeta(changedKey, 'clear').setMeta(LOAD, true))
  }

  /** Plain text at the cursor, in place of a selected text: an undo step of its own. */
  insertText(text: string): void {
    const view = this.view
    if (!view || !this.editable) return
    const tr = closeHistory(view.state.tr)
    // A selected picture or block stays.
    if (tr.selection instanceof NodeSelection) tr.setSelection(Selection.near(tr.selection.$to))
    const { $from, $to, from } = tr.selection
    const before = $from.parent.textBetween(0, $from.parentOffset, '\n', '\n')
    const after = $to.parent.textBetween($to.parentOffset, $to.parent.content.size, '\n', '\n')
    const put = spaced(before, text.replace(/\s+/g, ' '), after)
    tr.insertText(put.text)
    tr.setSelection(TextSelection.create(tr.doc, from + put.cursor))
    view.dispatch(view.hasFocus() ? tr.scrollIntoView() : tr)
    view.dispatch(closeHistory(view.state.tr))
  }

  focus(): void {
    this.view?.focus()
  }

  /** Read-only while a document is not (or cannot be) loaded for editing; programmatic loads still work. */
  setEditable(on: boolean): void {
    this.editable = on
    const view = this.view
    if (view) view.setProps({ editable: () => this.editable })
    else void this.ready.then(() => this.view?.setProps({ editable: () => this.editable }))
  }

  get isEditable(): boolean {
    return this.editable
  }

  private call(key: unknown, payload?: unknown): boolean {
    if (!this.editor) return false
    const cmds = this.editor.ctx.get(commandsCtx)
    return (cmds.call as (k: unknown, p?: unknown) => boolean)(key, payload)
  }

  /** Removes the "/query" text, then turns the block into `kind`. */
  applyBlock(kind: BlockKind, slash?: { from: number; to: number }): void {
    const view = this.view
    if (!view) return
    if (slash) view.dispatch(view.state.tr.delete(slash.from, slash.to))
    switch (kind) {
      case 'text':
        this.call(turnIntoTextCommand.key)
        break
      case 'h1':
      case 'h2':
      case 'h3':
        this.call(wrapInHeadingCommand.key, Number(kind[1]))
        break
      case 'bullet':
        this.call(wrapInBulletListCommand.key)
        break
      case 'ordered':
        this.call(wrapInOrderedListCommand.key)
        break
      case 'todo': {
        this.call(wrapInBulletListCommand.key)
        const v = this.view!
        const $f = v.state.selection.$from
        for (let d = $f.depth; d > 0; d--) {
          const n = $f.node(d)
          if (n.type.name === 'list_item') {
            v.dispatch(v.state.tr.setNodeMarkup($f.before(d), undefined, { ...n.attrs, checked: false }))
            break
          }
        }
        break
      }
      case 'quote':
        this.call(wrapInBlockquoteCommand.key)
        break
      case 'code':
        this.call(createCodeBlockCommand.key)
        break
      case 'table':
        this.call(insertTableCommand.key, { row: 3, col: 3 })
        break
      case 'divider':
        this.call(insertHrCommand.key)
        break
      case 'callout': {
        this.call(wrapInBlockquoteCommand.key)
        const v = this.view!
        v.dispatch(v.state.tr.insertText('💡 '))
        break
      }
      case 'image':
        break
    }
    this.view?.focus()
  }

  toggleMark(mark: 'strong' | 'em' | 'code'): void {
    this.call(mark === 'strong' ? toggleStrongCommand.key : mark === 'em' ? toggleEmphasisCommand.key : toggleInlineCodeCommand.key)
  }

  setLink(href: string): void {
    const view = this.view
    if (!view) return
    const { from, to } = view.state.selection
    const link = this.schema.marks.link
    const tr = href ? view.state.tr.addMark(from, to, link.create({ href })) : view.state.tr.removeMark(from, to, link)
    view.dispatch(tr)
    view.focus()
  }

  selectedText(): string {
    const view = this.view
    if (!view) return ''
    const { from, to } = view.state.selection
    return view.state.doc.textBetween(from, to, '\n')
  }

  /** Inserts an image (relative src) at `pos` (else the cursor) as its own paragraph. */
  insertImage(src: string, alt: string, pos: number | null): void {
    const view = this.view
    if (!view) return
    const s = this.schema
    const img = s.nodes.image.create({ src, alt })
    const at = pos ?? view.state.selection.from
    const $p = view.state.doc.resolve(Math.min(at, view.state.doc.content.size))
    const after = $p.depth > 0 ? $p.after(1) : $p.pos
    view.dispatch(view.state.tr.insert(after, s.nodes.paragraph.create(null, img)))
  }

  /** Adds an empty paragraph after the block at `pos` and puts the cursor in it. */
  insertAfter(pos: number, text = ''): void {
    const view = this.view
    if (!view) return
    const node = view.state.doc.nodeAt(pos)
    if (!node) return
    const at = pos + node.nodeSize
    const p = this.schema.nodes.paragraph.create(null, text ? this.schema.text(text) : null)
    const tr = view.state.tr.insert(at, p)
    tr.setSelection(TextSelection.create(tr.doc, at + 1 + text.length))
    view.dispatch(tr)
    view.focus()
  }

  /** Starts dragging the block at `pos` (the handle's dragstart): ProseMirror's own drop moves it. */
  dragBlock(pos: number, ev: DragEvent): void {
    const view = this.view
    if (!view) return
    const sel = NodeSelection.create(view.state.doc, pos)
    view.dispatch(view.state.tr.setSelection(sel))
    const slice = sel.content()
    const dom = view.nodeDOM(pos) as HTMLElement | null
    ev.dataTransfer?.setData('text/plain', slice.content.textBetween(0, slice.content.size, '\n'))
    if (dom && ev.dataTransfer) ev.dataTransfer.setDragImage(dom, 0, 0)
    ;(view as unknown as { dragging: unknown }).dragging = { slice, move: true }
  }

  /** The top-level block holding `pos` (or starting at it): its index and start; null past the end. */
  private topBlock(pos: number): { index: number; start: number; node: PMNode } | null {
    const doc = this.view?.state.doc
    if (!doc) return null
    const index = doc.resolve(Math.max(0, Math.min(pos, doc.content.size))).index(0)
    if (index >= doc.childCount) return null
    let start = 0
    for (let i = 0; i < index; i++) start += doc.child(i).nodeSize
    return { index, start, node: doc.child(index) }
  }

  /** Swaps the block at `pos` with the one above (-1) or below (1); both keep their own source, byte for byte. */
  moveBlock(pos: number, by: -1 | 1): void {
    const view = this.view
    if (!view || !this.editable || (by !== -1 && by !== 1)) return
    const at = this.topBlock(pos)
    if (!at) return
    const doc = view.state.doc
    const other = at.index + by
    if (other < 0 || other >= doc.childCount) return
    const near = doc.child(other)
    const lo = by === -1 ? at.start - near.nodeSize : at.start
    const pair = by === -1 ? [at.node, near] : [near, at.node]
    const sel = view.state.selection
    const inside = sel.from >= at.start && sel.to <= at.start + at.node.nodeSize
    const tr = view.state.tr.replaceWith(lo, lo + at.node.nodeSize + near.nodeSize, pair)
    const to = by === -1 ? lo : lo + near.nodeSize
    if (inside) tr.setSelection(Selection.near(tr.doc.resolve(Math.min(to + (sel.from - at.start), tr.doc.content.size))))
    this.shuffled = true
    view.dispatch(tr.scrollIntoView())
  }

  /** A copy of the block at `pos` right below it (written from the same source). */
  duplicateBlock(pos: number): void {
    const view = this.view
    if (!view || !this.editable) return
    const at = this.topBlock(pos)
    if (!at) return
    this.shuffled = true
    view.dispatch(view.state.tr.insert(at.start + at.node.nodeSize, at.node).scrollIntoView())
  }

  /** Removes the block at `pos` (the last one leaves an empty line). */
  deleteBlock(pos: number): void {
    const view = this.view
    if (!view || !this.editable) return
    const at = this.topBlock(pos)
    if (!at) return
    const end = at.start + at.node.nodeSize
    const tr = view.state.doc.childCount === 1 ? view.state.tr.replaceWith(at.start, end, this.schema.nodes.paragraph.create()) : view.state.tr.delete(at.start, end)
    view.dispatch(tr.scrollIntoView())
  }

  /** A table command at the cursor. The header row stays first: no row goes above it, and it is not deleted alone. */
  table(action: 'rowAbove' | 'rowBelow' | 'colLeft' | 'colRight' | 'deleteRow' | 'deleteCol' | 'deleteTable'): void {
    const view = this.view
    if (!view || !this.editable || !isInTable(view.state)) return
    const rect = selectedRect(view.state)
    const header = rect.top === 0
    const run = (cmd: (s: EditorState, d?: (tr: Transaction) => void) => boolean) => cmd(view.state, view.dispatch)
    switch (action) {
      case 'rowAbove':
        if (!header) this.call(addRowBeforeCommand.key)
        break
      case 'rowBelow':
        this.call(addRowAfterCommand.key)
        break
      case 'colLeft':
        this.call(addColBeforeCommand.key)
        break
      case 'colRight':
        this.call(addColAfterCommand.key)
        break
      case 'deleteRow':
        if (!header) run(deleteRow)
        break
      case 'deleteCol':
        run(rect.map.width <= 1 ? deleteTable : deleteColumn)
        break
      case 'deleteTable':
        run(deleteTable)
        break
    }
  }

  destroy(): void {
    this.dead = true
    void this.editor?.destroy()
  }
}

export type BlockKind = 'text' | 'h1' | 'h2' | 'h3' | 'bullet' | 'ordered' | 'todo' | 'quote' | 'code' | 'table' | 'image' | 'divider' | 'callout'

/** The 13 blocks of the / menu (DocEditor.dc.html), with their markdown. */
/** The menus render `titleKey` / `descKey`; `keys` is the language-neutral search index. */
export const SLASH_ITEMS: { kind: BlockKind; titleKey: string; descKey: string; ico: string; md: string; keys: string }[] = [
  { kind: 'text', titleKey: 'docs.block.text.title', descKey: 'docs.block.text.desc', ico: 'T', md: '', keys: 'szoveg text bekezdes' },
  { kind: 'h1', titleKey: 'docs.block.h1.title', descKey: 'docs.block.h1.desc', ico: 'H1', md: '#', keys: 'cimsor heading h1' },
  { kind: 'h2', titleKey: 'docs.block.h2.title', descKey: 'docs.block.h2.desc', ico: 'H2', md: '##', keys: 'cimsor heading h2' },
  { kind: 'h3', titleKey: 'docs.block.h3.title', descKey: 'docs.block.h3.desc', ico: 'H3', md: '###', keys: 'cimsor heading h3' },
  { kind: 'bullet', titleKey: 'docs.block.bullet.title', descKey: 'docs.block.bullet.desc', ico: '•', md: '-', keys: 'felsorolas lista bullet' },
  { kind: 'ordered', titleKey: 'docs.block.ordered.title', descKey: 'docs.block.ordered.desc', ico: '1.', md: '1.', keys: 'szamozott lista ordered' },
  { kind: 'todo', titleKey: 'docs.block.todo.title', descKey: 'docs.block.todo.desc', ico: '☐', md: '[ ]', keys: 'teendo todo feladat' }, // i18n-ignore: Hungarian search aliases next to the English ones
  { kind: 'quote', titleKey: 'docs.block.quote.title', descKey: 'docs.block.quote.desc', ico: '❝', md: '>', keys: 'idezet quote' },
  { kind: 'code', titleKey: 'docs.block.code.title', descKey: 'docs.block.code.desc', ico: '</>', md: '```', keys: 'kod code' },
  { kind: 'table', titleKey: 'docs.block.table.title', descKey: 'docs.block.table.desc', ico: '▦', md: '|', keys: 'tablazat table' },
  { kind: 'image', titleKey: 'docs.block.image.title', descKey: 'docs.block.image.desc', ico: '▧', md: '![]', keys: 'kep image' },
  { kind: 'divider', titleKey: 'docs.block.divider.title', descKey: 'docs.block.divider.desc', ico: '—', md: '---', keys: 'elvalaszto divider hr' },
  { kind: 'callout', titleKey: 'docs.block.callout.title', descKey: 'docs.block.callout.desc', ico: '💡', md: '> 💡', keys: 'kiemeles callout' }
]

const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

export function filterSlash(q: string, t?: TFunction) {
  const f = fold(q)
  return f ? SLASH_ITEMS.filter((i) => i.keys.includes(f) || (t !== undefined && fold(t(i.titleKey)).includes(f))) : SLASH_ITEMS
}
