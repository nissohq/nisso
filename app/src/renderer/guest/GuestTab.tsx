import { useState } from 'react'
import { useT } from '../i18n/I18nProvider'
import { Btn, Note } from '../settings/ui'
import { ConnectionsSection } from './ConnectionsSection'
import { JoinPage, WaitDialog } from './JoinPage'
import { OwnMcpPage } from './OwnMcpPage'
import { allowsOwnMcp, useGuestConnections } from './useGuest'

/** Settings › Sharing › Others' bots: the hosts this machine is connected to, and joining another. `join`: with the form at once. */
export function GuestTab({ join = false }: { join?: boolean }) {
  const { t } = useT()
  const { list, loaded, error } = useGuestConnections()
  const [adding, setAdding] = useState(join)
  const [waiting, setWaiting] = useState<string | null>(null)
  const [mcp, setMcp] = useState<string | null>(null)
  // 16: only while some bot of that host allows it; a host that takes it back closes the page.
  const lending = list.find((c) => c.id === mcp && allowsOwnMcp(c)) ?? null
  const joined = (id: string) => {
    setAdding(false)
    setWaiting(id)
  }
  const form = adding || list.length === 0
  return (
    <section className="gs-tab" aria-label={t('guest.tab')}>
      {error && (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      )}
      {loaded && lending && <OwnMcpPage key={lending.id} connection={lending} onBack={() => setMcp(null)} />}
      {loaded && !lending && (
        <>
          <p className="st-note">{list.length ? t('guest.conn.intro') : t('guest.join.intro')}</p>
          {form && <JoinPage onAsked={() => setAdding(true)} onJoined={joined} />}
          <ConnectionsSection list={list} onWait={setWaiting} onMcp={setMcp} />
          {!form && (
            <div>
              <Btn onClick={() => setAdding(true)}>{t('guest.conn.add')}</Btn>
            </div>
          )}
        </>
      )}
      {waiting && <WaitDialog id={waiting} onClose={() => setWaiting(null)} />}
    </section>
  )
}
