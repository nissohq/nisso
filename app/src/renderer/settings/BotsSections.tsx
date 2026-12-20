import { useEffect, useMemo, useState } from 'react'
import { countsTowardBadge } from '../../shared/inbox'
import type { Toolset } from '../../shared/admin'
import { useBotLifecycle, useBots } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { useInbox } from '../hooks/useInbox'
import { useNav } from '../shell/Nav'
import { Btn, Group, Note, Row } from './ui'
import { botLabel as labelOf } from '../../shared/main-bot'

/** The main agent (profile `default`) first, the rest in the server's order. */
const defaultFirst = <T extends { name: string }>(bots: readonly T[]): T[] => [...bots.filter((b) => b.name === 'default'), ...bots.filter((b) => b.name !== 'default')]

const botLabel = (b: { name: string; displayName: string }): string => labelOf(b.name, b.displayName)

interface Facts {
  toolsets: Toolset[] | null
  keys: number | null
}

/** Per-bot tool and key facts, loaded in parallel; a failed read leaves that fact unknown (null). */
function useBotFacts(names: string[]): Record<string, Facts> {
  const [facts, setFacts] = useState<Record<string, Facts>>({})
  const key = names.join('|')
  useEffect(() => {
    let live = true
    for (const name of names) {
      const one = <T,>(f: () => Promise<T>): Promise<T | null> => Promise.resolve().then(f).catch(() => null)
      void Promise.all([one(() => window.nisso.adminToolsets(name)), one(() => window.nisso.adminEnvKeys(name))]).then(([toolsets, keys]) => {
        if (live) setFacts((f) => ({ ...f, [name]: { toolsets, keys: keys ? keys.filter((k) => k.isSet).length : null } }))
      })
    }
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  return facts
}

/** Bots: one row per bot with whether its gateway (which runs its scheduled jobs) is up. */
export function BotsSection() {
  const { t } = useT()
  const nav = useNav()
  const all = useBots()
  const { life } = useBotLifecycle(0)
  const bots = useMemo(() => defaultFirst(all), [all])
  return (
    <Group title={t('settings.bots.list')}>
      {bots.length === 0 && <Note>{t('settings.bots.none')}</Note>}
      {bots.map((b) => {
        const l = life.get(b.name)
        const running = l?.gatewayRunning === true
        return (
          <Row
            key={b.name}
            bot={b.name}
            label={botLabel(b)}
            meta={l ? (running ? t('settings.bots.running') : t('settings.bots.asleep')) : ''}
            metaTone={running ? 'ok' : 'dim'}
          >
            <Btn label={t('settings.bots.openBot', { name: botLabel(b) })} onClick={() => nav.openBot(b.name)}>
              {t('settings.bots.open')}
            </Btn>
          </Row>
        )
      })}
    </Group>
  )
}

/** Permissions: per bot how many tools and keys it has; the editors live on the bot's page. */
export function PermsSection() {
  const { t } = useT()
  const nav = useNav()
  const all = useBots()
  const bots = useMemo(() => defaultFirst(all), [all])
  const inbox = useInbox()
  const names = useMemo(() => bots.map((b) => b.name), [bots])
  const facts = useBotFacts(names)
  const waiting = useMemo(() => {
    const now = Math.floor(Date.now() / 1000)
    return inbox.filter((i) => (i.kind === 'approval' || i.kind === 'chat-approval') && countsTowardBadge(i, now)).length
  }, [inbox])
  return (
    <>
      <Group title={t('settings.bots.perBot')} desc={t('settings.bots.perBotDesc')}>
        {bots.length === 0 && <Note>{t('settings.bots.none')}</Note>}
        {bots.map((b) => {
          const f = facts[b.name]
          const tools = f?.toolsets ? f.toolsets.filter((ts) => ts.enabled).reduce((n, ts) => n + ts.tools.length, 0) : null
          const desc = tools === null && f?.keys == null ? undefined : [tools === null ? '' : t('settings.bots.toolsOn', { count: tools }), f?.keys == null ? '' : t('settings.bots.keys', { count: f.keys })].filter(Boolean).join(' · ')
          return (
            <Row key={b.name} bot={b.name} label={botLabel(b)} desc={desc}>
              <Btn label={t('settings.bots.toolsFor', { name: botLabel(b) })} onClick={() => nav.openBot(b.name, 'tools')}>
                {t('settings.bots.tools')}
              </Btn>
            </Row>
          )
        })}
      </Group>
      <Group title={t('settings.bots.approval')}>
        <Row label={t('settings.bots.needsYou')} desc={waiting > 0 ? t('settings.bots.waiting', { count: waiting }) : t('settings.bots.nothingWaiting')}>
          <Btn onClick={() => nav.navigate('inbox')}>{t('settings.bots.open')}</Btn>
        </Row>
      </Group>
    </>
  )
}
