// A page's own alert / confirm / prompt in a bot browser. An open one must be closed before its page goes away: when a
// debugger detaches (a tab closes) while a dialog is still open and its page is no longer the active one, Chromium stops
// the whole app (PageHandler::Disable, "std::get: wrong alternative for variant"; Electron 45.4.1). So Nisso answers
// them here instead of Electron: `-run-dialog` is Electron's own event and is checked by a test against its version.
import type { WebContents } from 'electron'

/** A dialog that nobody answers stops the page's script: after this long it is closed. */
export const DIALOG_WAIT_MS = 20_000

export interface PageDialogInfo {
  frame?: unknown
  dialogType: 'alert' | 'confirm' | 'prompt' | string
  messageText?: string
  defaultPromptText?: string
}

export interface PageDialogs {
  /** Answers the open dialog; false when there is none. */
  answer(accept: boolean, text?: string): boolean
  /** Closes the open dialog, before the page goes away. */
  settle(): void
  /** The page's process ended under an open dialog: neither the dialog, the debugger nor the page may be touched again. */
  lost(): boolean
}

export interface PageDialogDeps {
  /** The owner uses this page: they are asked. Otherwise the dialog waits for the bot (Page.handleJavaScriptDialog). */
  forOwner(): boolean
  ask?(info: PageDialogInfo, signal: AbortSignal): Promise<boolean>
}

type Answer = (accept: boolean, text: string) => void

export function watchPageDialogs(contents: WebContents, d: PageDialogDeps): PageDialogs {
  // The event is not in Electron's public types.
  const c = contents as unknown as NodeJS.EventEmitter & { mainFrame?: unknown }
  let open: { reply: Answer; type: string; timer?: NodeJS.Timeout; abort: AbortController } | null = null
  let leaving = false
  let lost = false

  const answer = (accept: boolean, text = ''): boolean => {
    const o = open
    if (!o) return false
    open = null
    clearTimeout(o.timer)
    o.reply(accept, text)
    o.abort.abort()
    return true
  }
  // An alert has only an OK; nothing is agreed to in anybody's name.
  const settle = (): void => void answer(open?.type === 'alert')

  c.removeAllListeners('-run-dialog')
  c.on('-run-dialog', (info: PageDialogInfo, reply: Answer) => {
    settle()
    // The page is already being left, or a frame inside it asks, which can go away without a word: never keep it open.
    if (leaving || (info.frame && c.mainFrame && info.frame !== c.mainFrame)) return reply(info.dialogType === 'alert', '')
    const mine = { reply, type: info.dialogType, abort: new AbortController(), timer: undefined as NodeJS.Timeout | undefined }
    open = mine
    if (d.ask && d.forOwner()) {
      d.ask(info, mine.abort.signal).then(
        (ok) => void (open === mine && answer(ok)),
        () => void (open === mine && settle())
      )
      return
    }
    mine.timer = setTimeout(() => void (open === mine && settle()), DIALOG_WAIT_MS)
    mine.timer.unref?.()
  })
  c.on('did-start-navigation', (n: { isMainFrame?: boolean; isSameDocument?: boolean }) => {
    if (!n.isMainFrame || n.isSameDocument) return
    leaving = true
    settle()
  })
  for (const ev of ['did-navigate', 'did-fail-load', 'did-fail-provisional-load', 'did-stop-loading']) c.on(ev, () => (leaving = false))
  const gone = (): void => {
    if (!open) return
    lost = true
    clearTimeout(open.timer)
    open.abort.abort()
    open = null
  }
  c.on('render-process-gone', gone)
  c.on('destroyed', gone)

  return { answer, settle, lost: () => lost }
}
