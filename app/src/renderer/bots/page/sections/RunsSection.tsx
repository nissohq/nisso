import { useCallback, useState } from 'react'
import type { SessionListItem } from '../../../../shared/chat'
import { ChatView } from '../../../chat/ChatView'
import { SessionList, sessionTitle } from '../../../sessions/SessionList'
import { ChatHead } from './ConversationsSection'
import { runPreview, runMark } from './runs'
import { useT } from '../../../i18n/I18nProvider'

/** Runs (BotDetail mockup): the bot's automatic runs with ✓/✗ and "Scheduled · 7:00 · 3m 40s"; the read-only
 * transcript on the right. Nothing is selected at first. */
export function RunsSection({ bot, displayName }: { bot: string; displayName: string }) {
  const { t } = useT()
  const [sel, setSel] = useState<SessionListItem | null>(null)
  const [listed, setListed] = useState<number | null>(null)
  const onLoaded = useCallback((rows: SessionListItem[]) => setListed(rows.length), [])

  return (
    <div className="bots-body bp-conv">
      <SessionList
        key={`${bot}:runs`}
        variant="bot"
        searchPlaceholder={t('bots.runs.search')}
        profile={bot}
        automatic
        hideNew
        selectedId={sel?.id ?? null}
        onLoaded={onLoaded}
        onSelect={(_id, _p, row) => setSel(row)}
        rowMark={runMark}
        rowPreview={runPreview}
      />
      <div className="sessions-chat bp-chat">
        {sel ? (
          <>
            <ChatHead title={sessionTitle(sel)} sub={runPreview(sel)} session={sel} />
            <ChatView headless key={sel.id} storedId={sel.id} profile={bot} displayName={displayName} onCreated={() => {}} />
          </>
        ) : (
          listed !== null && <p className="bp-chat-empty">{listed > 0 ? t('bots.runs.pick') : t('bots.runs.empty')}</p>
        )}
      </div>
    </div>
  )
}
