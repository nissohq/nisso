// BotCreate-12/13: once a bot was just made, its overview starts with "<Name> is ready…" and "Try it".
// The bot page (lane B) mounts <CreatedBanner profile=…/> at the top of the overview; it renders nothing otherwise.
import { useSyncExternalStore } from 'react'
import { templateById } from '../../../shared/bot-templates'
import type { BotTemplate } from '../../../shared/bots'
import { useNav } from '../../shell/Nav'
import { Btn, Row, Rows } from './ui'
import './bot-create.css'
import { useT } from '../../i18n/I18nProvider'

export interface JustCreated {
  id: string
  name: string
  /** Telegram is live (connected). */
  telegram: boolean
  templateId: BotTemplate['id'] | null
}

const made = new Map<string, JustCreated>()
const listeners = new Set<() => void>()
let version = 0
const emit = () => {
  version++
  for (const l of listeners) l()
}

export const justCreated = {
  mark(j: JustCreated): void {
    made.set(j.id, j)
    emit()
  },
  get: (id: string): JustCreated | null => made.get(id) ?? null,
  dismiss(id: string): void {
    if (made.delete(id)) emit()
  }
}

const subscribe = (fn: () => void) => {
  listeners.add(fn)
  return () => void listeners.delete(fn)
}

/** The bot was made in this app session (and its "is ready" banner was not dismissed). */
export function useJustCreated(profile: string): JustCreated | null {
  useSyncExternalStore(subscribe, () => version)
  return made.get(profile) ?? null
}

function useStart(profile: string) {
  const nav = useNav()
  return (draft?: string) => {
    justCreated.dismiss(profile)
    nav.openSession('', profile, draft)
  }
}

/** "<Name> is ready…" with "Start a conversation" (top of the overview). */
export function CreatedBanner({ profile }: { profile: string }) {
  const { t } = useT()
  const j = useJustCreated(profile)
  const start = useStart(profile)
  if (!j) return null
  return (
    <div className="bc-banner" role="status">
      <span>{j.telegram ? t('bots.created.withTelegram', { name: j.name }) : t('bots.created.noTelegram', { name: j.name })}</span>
      <Btn onClick={() => start()}>{t('bots.created.startChat')}</Btn>
    </div>
  )
}

/** "Try it": the template's first questions, under the checklist (BotCreate-12). */
export function CreatedTry({ profile }: { profile: string }) {
  const { t: tr } = useT()
  const j = useJustCreated(profile)
  const start = useStart(profile)
  const t = j?.templateId ? templateById(j.templateId) : null
  if (!t || t.tryAskingKeys.length === 0) return null
  return (
    <div className="bc-created">
      <div className="bc-try">
        <div className="bc-try-head">
          <b>{tr('bots.created.tryIt')}</b>
          <span>{tr('bots.created.tryItSub', { template: tr(t.titleKey) })}</span>
        </div>
        <Rows>
          {t.tryAskingKeys.map((k) => {
            const q = tr(k)
            return <Row key={k} ico="›" label={q} onPick={() => start(q)} />
          })}
        </Rows>
      </div>
    </div>
  )
}
