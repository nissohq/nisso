/**
 * A click on the edge tab makes Nisso the active app: macOS does that whatever the window's options. When the chat
 * closes, the app that was in front gets the focus back, and Nisso's own window does not jump forward in its place
 * (spec 2026-12-16-edge-tab-design, Trial).
 */

/** How long macOS may take to settle who is in front. */
const SETTLE_MS = 400

interface AppPort {
  on(ev: 'did-become-active' | 'did-resign-active', fn: () => void): unknown
  on(ev: 'browser-window-focus', fn: (e: any, win: any) => void): unknown
  hide(): void
}

interface OwnWindow {
  isDestroyed(): boolean
  isVisible(): boolean
  hide(): void
  show(): void
}

interface FocusDeps {
  app: AppPort
  /** Nisso's other windows that are on the screen. */
  others(): { setFocusable(on: boolean): void; isDestroyed(): boolean }[]
  /** All of Nisso's other windows, on the screen or not. */
  windows(): OwnWindow[]
  /** The whole app is hidden (Cmd+H, Hide Others, `app.hide()`). */
  hidden(): boolean
  /** The pointer is on the tab or the chat. */
  overEdge(): boolean
  isEdge(win: unknown): boolean
  /** The tab again, without the focus (`app.hide()` takes it away too). */
  showTab(): void
}

export class EdgeFocus {
  private active = false
  /** One of Nisso's own windows was in use since Nisso came to the front. */
  private own = false
  private waiting: ReturnType<typeof setTimeout> | null = null
  /** The windows on the screen the last time Nisso was not hidden. */
  private seen: OwnWindow[] = []
  /** Hidden with the app, and kept so while the tab is on the screen. */
  private aside: OwnWindow[] = []

  constructor(private readonly d: FocusDeps) {
    d.app.on('did-become-active', () => {
      this.active = true
      if (!d.overEdge()) this.restore()
      this.look()
    })
    d.app.on('did-resign-active', () => {
      this.active = false
      this.own = false
      this.back()
      this.look()
    })
    d.app.on('browser-window-focus', (_e, win: unknown) => {
      if (d.isEdge(win)) return
      this.own = true
      this.aside = []
      this.look()
    })
  }

  /** macOS took the tab away with the whole app. */
  tabHidden(): void {
    this.waiting ??= setTimeout(() => this.back(), SETTLE_MS)
  }

  /** Once macOS has settled: a window that is going away with the app still counts. */
  private look(): void {
    setTimeout(() => {
      if (!this.d.hidden()) this.seen = this.d.windows().filter((w) => !w.isDestroyed() && w.isVisible())
    }, SETTLE_MS)
  }

  private restore(): void {
    const back = this.aside
    this.aside = []
    for (const w of back) if (!w.isDestroyed() && !w.isVisible()) w.show()
  }

  /** Runs `hide` and gives the focus back to where it was. */
  leave(hide: () => void): void {
    if (!this.active || this.own) return hide()
    const others = this.d.others()
    if (others.length) {
      // `app.hide()` would take them away. They stay behind as long as they cannot take the focus.
      for (const w of others) w.setFocusable(false)
      hide()
      setTimeout(() => others.forEach((w) => !w.isDestroyed() && w.setFocusable(true)), SETTLE_MS)
      return
    }
    hide()
    this.waiting = setTimeout(() => this.back(), SETTLE_MS)
    this.d.app.hide()
  }

  /** Also when the owner hid Nisso (Cmd+H): the tab stays. */
  private back(): void {
    if (this.waiting) clearTimeout(this.waiting)
    this.waiting = null
    // A window shown in a hidden app brings all the others back with it.
    if (this.d.hidden()) {
      this.aside = [...new Set([...this.aside, ...this.seen])]
      for (const w of this.d.windows()) if (!w.isDestroyed()) w.hide()
    }
    this.d.showTab()
  }
}
