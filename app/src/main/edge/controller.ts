import { sameEdgeView, type EdgeState, type EdgeTarget, type EdgeView } from '../../shared/edge'
import { chatRect, displayOf, dropChat, dropTab, tabRect, type Display, type EdgePlace, type Rect } from './geometry'

export interface EdgeWin {
  setBounds(r: Rect): void
  getBounds(): Rect
  showInactive(): void
  showFocused(): void
  hide(): void
  destroy(): void
  isDestroyed(): boolean
}

export interface EdgeDeps {
  createTab(): EdgeWin
  /** `onMoved`: where the window stands once it has settled. `onGone`: its page crashed. */
  createChat(onMoved: (r: Rect) => void, onGone: () => void): EdgeWin
  displays(): Display[]
  primaryId(): number
  cursor(): { x: number; y: number }
  place: { get(): EdgePlace; set(p: EdgePlace): void }
  send(s: EdgeState): void
  /** The chat window is gone, and with it the conversations that it had open. */
  chatGone(): void
  openInApp(t: EdgeTarget): void
  /** Runs `hide` and gives the focus back to the app in use (EdgeFocus). */
  leave(hide: () => void): void
}

/** Until the page has told how high its content is. */
const FIRST_HEIGHT = 200

const same = (a: Rect, b: Rect): boolean => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height

/** The tab at the side of the screen and the chat window next to it: what is open, and where they stand. */
export class EdgeController {
  private tab: EdgeWin | null = null
  private chat: EdgeWin | null = null
  private open: EdgeView | null = null
  private height = FIRST_HEIGHT
  private drop: { cursor: { x: number; y: number }; tab: Rect } | null = null

  constructor(private readonly d: EdgeDeps) {}

  setEnabled(on: boolean): void {
    if (!on) return this.dispose()
    if (this.tab) return
    this.tab = this.d.createTab()
    this.placeTab()
    this.tab.showInactive()
  }

  /** The tab again after macOS hid the app's windows. */
  showTab(): void {
    this.tab?.showInactive()
  }

  state(): EdgeState {
    return { side: this.d.place.get().side, open: this.open }
  }

  /** A click on a bot or on Needs you. */
  toggle(v: EdgeView): void {
    if (!this.tab) return
    if (sameEdgeView(this.open, v)) return this.close()
    const wasOpen = this.open !== null
    this.open = v
    this.d.send(this.state())
    this.showChat(!wasOpen)
  }

  close(): void {
    if (!this.open) return
    this.open = null
    this.d.send(this.state())
    this.d.leave(() => this.chat?.hide())
  }

  /** macOS took the chat away with the app (Cmd+H). */
  chatHidden(): void {
    if (!this.open || this.drop) return
    this.open = null
    this.chat?.hide()
    this.d.send(this.state())
  }

  tabHeight(px: number): void {
    if (!Number.isFinite(px) || px <= 0 || px === this.height) return
    this.height = px
    if (!this.drop) this.placeTab()
  }

  /** The tab is dragged: its page tells when, the cursor is read here (the page moves with the window). */
  drag(phase: 'start' | 'move' | 'end'): void {
    if (!this.tab) return
    if (phase === 'start') {
      this.drop = { cursor: this.d.cursor(), tab: this.tab.getBounds() }
      if (this.open) this.chat?.hide()
      return
    }
    if (!this.drop) return
    const { cursor, tab } = this.drop
    const at = this.d.cursor()
    if (phase === 'move') return this.tab.setBounds({ ...tab, x: tab.x + at.x - cursor.x, y: tab.y + at.y - cursor.y })
    this.drop = null
    this.d.place.set(dropTab(this.d.place.get(), at, tab.y + at.y - cursor.y + tab.height / 2, this.d.displays()))
    this.placeTab()
    this.d.send(this.state())
    if (this.open) this.showChat(true)
    else this.d.leave(() => {})
  }

  displaysChanged(): void {
    this.placeTab()
    if (this.chat) this.chat.setBounds(this.chatAt())
  }

  openInApp(t: EdgeTarget): void {
    if (this.open) {
      this.open = null
      this.d.send(this.state())
      this.chat?.hide() // Nisso's own window takes the focus now
    }
    this.d.openInApp(t)
  }

  dispose(): void {
    this.drop = null
    this.dropChatWindow()
    if (this.tab && !this.tab.isDestroyed()) this.tab.destroy()
    this.tab = null
  }

  private display(): Display {
    return displayOf(this.d.place.get(), this.d.displays(), this.d.primaryId())
  }

  private tabAt(): Rect {
    return tabRect(this.d.place.get(), this.display(), this.height)
  }

  private chatAt(): Rect {
    return chatRect(this.d.place.get(), this.display(), this.tabAt(), this.d.displays())
  }

  private placeTab(): void {
    this.tab?.setBounds(this.tabAt())
  }

  private showChat(place: boolean): void {
    this.chat ??= this.d.createChat(
      (r) => this.chatMoved(r),
      () => this.dropChatWindow()
    )
    if (place) this.chat.setBounds(this.chatAt())
    this.chat.showFocused()
  }

  private chatMoved(r: Rect): void {
    if (!this.chat || !this.open || this.drop || same(r, this.chatAt())) return
    this.d.place.set(dropChat(this.d.place.get(), r, this.display()))
    // Pulled over the edge of the screen: back inside.
    const at = this.chatAt()
    if (!same(at, r)) this.chat.setBounds(at)
  }

  private dropChatWindow(): void {
    if (!this.chat) return
    if (!this.chat.isDestroyed()) this.chat.destroy()
    this.chat = null
    this.d.chatGone()
    if (!this.open) return
    this.open = null
    this.d.send(this.state())
  }
}
