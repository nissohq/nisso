import { useEffect, useState, type ReactNode } from 'react'
import type { InboxItem } from '../../shared/inbox'
import { translateLive } from '../../shared/i18n/errors'
import { useT } from '../i18n/I18nProvider'
import { ChatView } from '../chat/ChatView'
import { DocTab } from '../docs/DocTab'
import { ItemDetail } from '../home/ItemDetail'
import { FileViewer } from '../viewers/FileViewer'
import { ImageTabView, SnippetView } from '../viewers/SnippetView'
import { UrlView } from '../viewers/UrlView'
import type { PaneStore, PaneTab } from './store'

/** What a tab renderer may use besides its tab. */
export interface TabContext {
  items: InboxItem[]
  close(tabId: string): void
  retitle(tabId: string, title: string): void
  retarget(tabId: string, sessionId: string): void
  /** A file tab follows its file to a new path. */
  repath?(tabId: string, path: string): void
  /** Left out where a new conversation cannot change its bot (the phone's sheet). */
  giveTo?: PaneStore['giveTo']
}

type Renderers = { [K in PaneTab['kind']]: (tab: Extract<PaneTab, { kind: K }>, ctx: TabContext) => ReactNode }

function Placeholder({ target }: { target: string }) {
  const { t } = useT()
  return (
    <div className="pane-placeholder">
      <p className="muted-line">{t('pane.opening')}</p>
      <p className="muted-line pane-placeholder-path">{target}</p>
    </div>
  )
}

/**
 * An inbox item tab. Once the item resolves (the bot unblocked it, an approval went through in the discussion)
 * the tab keeps its last snapshot, marked "Closed", so an open discussion is not cut off.
 */
function ItemTab({ itemKey, title, items, onClose }: { itemKey: string; title: string; items: InboxItem[]; onClose: () => void }) {
  const live = items.find((i) => i.key === itemKey) ?? null
  const [snapshot, setSnapshot] = useState<InboxItem | null>(null)
  useEffect(() => {
    if (live) setSnapshot(live)
  }, [live])
  const shown = live ?? snapshot
  return shown ? <ItemDetail item={shown} onClose={onClose} resolved={!live} /> : <Placeholder target={title} />
}

/**
 * One renderer per tab kind: file/url tabs use the viewers (Task 3); `snippet` (a chat code block,
 * html previewed sandboxed) and `image` (a data URL) come from Task 5. Adding a kind to PaneTab without a
 * renderer here is a type error.
 */
export const tabRenderers: Renderers = {
  item: (tab, ctx) => <ItemTab itemKey={tab.itemKey} title={tab.title} items={ctx.items} onClose={() => ctx.close(tab.id)} />,
  task: (tab, ctx) => (
    <ItemDetail
      task={{ board: tab.board, taskId: tab.taskId }}
      onClose={() => ctx.close(tab.id)}
      onTitle={(title) => ctx.retitle(tab.id, title)}
    />
  ),
  file: (tab, ctx) => (tab.edit ? <DocTab path={tab.path} onClose={() => ctx.close(tab.id)} onMoved={ctx.repath && ((p) => ctx.repath!(tab.id, p))} /> : <FileViewer path={tab.path} />),
  url: (tab) => <UrlView url={tab.url} />,
  snippet: (tab) => <SnippetView title={tab.title} code={tab.code} language={tab.language} />,
  image: (tab) => <ImageTabView title={tab.title} dataUrl={tab.dataUrl} />,
  // An empty sessionId is a "new conversation" tab: the session is created on the first send and the tab
  // adopts its id. The pane keys content by tab id, so adopting does not remount the ChatView.
  chat: (tab, ctx) => (
    <ChatView
      storedId={tab.sessionId || null}
      profile={tab.profile}
      draft={tab.draft}
      sendDraft={tab.send}
      start={tab.start}
      inPane
      onPickBot={ctx.giveTo && ((profile, kept) => ctx.giveTo?.(tab.id, profile, kept))}
      onTitle={(title) => ctx.retitle(tab.id, title)}
      onCreated={(id) => {
        ctx.retarget(tab.id, id)
        ctx.retitle(tab.id, translateLive('pane.chatTitle'))
      }}
    />
  )
}

export function renderTab(tab: PaneTab, ctx: TabContext): ReactNode {
  return (tabRenderers[tab.kind] as (t: PaneTab, c: TabContext) => ReactNode)(tab, ctx)
}
