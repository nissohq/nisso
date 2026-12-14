import type { ConnectionView, OwnMcpServer, OwnMcpView } from '../../shared/sharing-guest'
import { useT } from '../i18n/I18nProvider'
import { Btn, Group, Note, Row, Switch } from '../settings/ui'
import { hostOf, useOwnMcp } from './useGuest'

// The words that go by a value, written out: a key that no source names counts as unused.
const WHY_KEY = {
  oauth: 'guest.mcp.why.oauth',
  sse: 'guest.mcp.why.sse',
  variable: 'guest.mcp.why.variable',
  app: 'guest.mcp.why.app',
  broken: 'guest.mcp.why.broken'
} as const satisfies Record<OwnMcpView['refused'][number]['why'], string>

/** 16: the guest's own MCP servers, as lent to one host. Shown only while some bot of that host allows it. */
export function OwnMcpPage({ connection, onBack }: { connection: ConnectionView; onBack: () => void }) {
  const { t } = useT()
  const host = hostOf(connection)
  const { view, error, lend, forget } = useOwnMcp(connection.id)
  const title = t('guest.mcp.title', { host })
  if (view && !view.allowed) return null
  return (
    <section className="gs-mcp" aria-label={title}>
      <header className="gs-mcp-head">
        <Btn onClick={onBack}>{t('guest.mcp.back')}</Btn>
        <h2 className="gs-mcp-title">{title}</h2>
      </header>
      <p className="st-note">{t('guest.mcp.intro', { host })}</p>
      {error && (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      )}
      {view && (
        <>
          <Group title={t('guest.mcp.servers')}>
            {view.servers.length === 0 && <Row label={t('guest.mcp.none')} />}
            {view.servers.map((s) => (
              <Server key={s.name} s={s} host={host} onLend={(on) => lend(s.name, on)} onForget={(tool) => forget(s.name, tool)} />
            ))}
          </Group>
          {view.refused.length > 0 && (
            <Group title={t('guest.mcp.refused')}>
              {view.refused.map((r) => (
                <div key={r.name} className="gs-mcp-refused">
                  <Row label={r.name} desc={t(WHY_KEY[r.why])} />
                </div>
              ))}
            </Group>
          )}
        </>
      )}
      <Group title={t('guest.mcp.know')} desc={t('guest.mcp.encoded')}>
        <Row label={t('guest.mcp.runs')} desc={t('guest.mcp.runsDesc')} />
        <Row label={t('guest.mcp.reads', { host })} desc={t('guest.mcp.readsDesc')} />
        <Row label={t('guest.mcp.memory')} desc={t('guest.mcp.memoryDesc')} />
      </Group>
    </section>
  )
}

function Server({ s, host, onLend, onForget }: { s: OwnMcpServer; host: string; onLend: (on: boolean) => void; onForget: (tool: string) => void }) {
  const { t } = useT()
  const state =
    s.state === 'on'
      ? s.leftOut > 0
        ? s.tools > 0
          ? t('guest.mcp.leftOutSome', { count: s.leftOut, lent: s.tools })
          : t('guest.mcp.leftOutAll')
        : t('guest.mcp.tools', { count: s.tools })
      : s.state === 'starting'
        ? t('guest.mcp.starting')
        : s.state === 'failed'
          ? t('guest.mcp.failed')
          : s.lent
            ? t('guest.mcp.waits', { host })
            : t('guest.mcp.off')
  const bots = (names: string[]): string => names.map((n) => n || t('guest.someBot')).join(', ')
  return (
    <>
      <Row label={s.name} desc={state}>
        <Switch checked={s.lent} label={s.name} onChange={() => onLend(!s.lent)} />
      </Row>
      {s.alwaysFor.length > 0 && (
        <div className="gs-mcp-always" role="group" aria-label={t('guest.mcp.always', { server: s.name })}>
          {s.alwaysFor.map((a) => (
            <Row key={a.tool} label={a.tool} desc={a.bots.length > 1 ? t('guest.mcp.alwaysMany', { bots: bots(a.bots) }) : t('guest.mcp.alwaysOne', { bot: bots(a.bots) })}>
              <Btn label={t('guest.mcp.forgetTool', { tool: a.tool })} onClick={() => onForget(a.tool)}>
                {t('guest.mcp.forget')}
              </Btn>
            </Row>
          ))}
        </div>
      )}
    </>
  )
}
