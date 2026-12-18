import { join } from 'node:path'
import { app, BrowserWindow, screen } from 'electron'
import { isEdgeTarget, isEdgeView } from '../../shared/edge'
import { IPC } from '../../shared/ipc'
import { openWith, type WindowControl } from '../background'
import { broadcaster } from '../broadcast-electron'
import { handleIpc } from '../ipc-guard'
import { onAppPrefsChanged, type Services } from '../services'
import { StateFile } from '../state-file'
import { EdgeController } from './controller'
import { createChatWindow, createTabWindow, type EdgePage, type TabWin } from './create-window'
import { EDGE_CLIENT, isEdgeWindow } from './edge-window'
import { EdgeFocus } from './focus'
import { EdgePlaceStore } from './place'

/** The tab at the side of the screen: shown once the setup is done and as long as Settings has it on. */
export function startEdge(s: Services, win: WindowControl, page: EdgePage): void {
  if (process.platform !== 'darwin') return
  const focus = new EdgeFocus({
    app,
    others: () => BrowserWindow.getAllWindows().filter((w) => !isEdgeWindow(w) && w.isVisible() && !w.isMinimized()),
    windows: () => BrowserWindow.getAllWindows().filter((w) => !isEdgeWindow(w) && !w.isMinimized()),
    hidden: () => app.isHidden(),
    overEdge: () => {
      const p = screen.getCursorScreenPoint()
      return BrowserWindow.getAllWindows().some((w) => {
        const b = w.getBounds()
        return isEdgeWindow(w) && w.isVisible() && p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height
      })
    },
    isEdge: (w) => isEdgeWindow(w as object),
    showTab: () => controller.showTab()
  })
  let tab: TabWin | null = null
  const glass = (): void => tab?.setGlass(s.prefs.get().edgeGlass > 0, controller.state().side)
  const controller: EdgeController = new EdgeController({
    createTab: () => {
      tab = createTabWindow(page, () => focus.tabHidden())
      return tab
    },
    createChat: (onMoved, onGone) => createChatWindow(page, onMoved, onGone, () => controller.close(), () => controller.chatHidden()),
    displays: () => screen.getAllDisplays(),
    primaryId: () => screen.getPrimaryDisplay().id,
    cursor: () => screen.getCursorScreenPoint(),
    place: new EdgePlaceStore(new StateFile(join(app.getPath('userData'), 'edge-tab.json'))),
    send: (st) => {
      s.chat.setAway(EDGE_CLIENT, st.open === null)
      broadcaster.send(IPC.edgeStateChanged, st)
      glass()
    },
    chatGone: () => s.chat.clientGone(EDGE_CLIENT),
    openInApp: (t) => openWith(win, IPC.edgeTarget, t),
    leave: (hide) => focus.leave(hide)
  })
  handleIpc(IPC.edgeState, () => controller.state())
  handleIpc(IPC.edgeToggle, (v: unknown) => {
    if (isEdgeView(v)) controller.toggle(v)
  })
  handleIpc(IPC.edgeClose, () => controller.close())
  handleIpc(IPC.edgeTabHeight, (px: unknown) => controller.tabHeight(Number(px)))
  handleIpc(IPC.edgeDrag, (phase: unknown) => {
    if (phase === 'start' || phase === 'move' || phase === 'end') controller.drag(phase)
  })
  handleIpc(IPC.edgeOpenInApp, (t: unknown) => {
    if (isEdgeTarget(t)) controller.openInApp(t)
  })
  for (const ev of ['display-added', 'display-removed', 'display-metrics-changed'] as const) screen.on(ev as 'display-added', () => controller.displaysChanged())

  const apply = (): void => {
    const p = s.prefs.get()
    controller.setEnabled(p.edgeTab && p.onboarding.status === 'done')
    glass()
  }
  onAppPrefsChanged(apply)
  s.onboarding?.on('finished', apply)
  app.on('before-quit', () => controller.dispose())
  apply()
}
