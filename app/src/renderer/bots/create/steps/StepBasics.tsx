import { useRef } from 'react'
import { BOT_TEMPLATES } from '../../../../shared/bot-templates'
import type { BotTemplate, NameCheck } from '../../../../shared/bots'
import { toAvatarDataUrl } from '../../BotAvatar'
import { applyTemplate, idLine, nameError, SWATCHES, TEMPLATE_COLOR, type StartKind } from '../draft'
import { Btn, Field, Seg } from '../ui'
import type { StepProps } from './types'
import { useT } from '../../../i18n/I18nProvider'
import type { RelativeT } from '../../../../shared/i18n/format'
import { botLabel, MAIN_BOT } from '../../../../shared/main-bot'

const START_KEYS: { key: StartKind; labelKey: string }[] = [
  { key: 'tpl', labelKey: 'bots.wizard.start.template' },
  { key: 'blank', labelKey: 'bots.wizard.start.blank' },
  { key: 'clone', labelKey: 'bots.wizard.start.clone' }
]

const metaOf = (t: BotTemplate, tr: RelativeT): string => {
  if (t.id === 'empty') return tr('bots.wizard.tplMeta.defaultTools')
  return [t.model?.model ?? tr('bots.progress.likeAssistant'), tr('bots.wizard.tplMeta.skills', { count: t.keepSkills.length }), ...(t.routine ? [tr('bots.wizard.tplMeta.routine')] : [])].join(' · ')
}

export function StepBasics({ d, set, data, check, onOpenBot }: StepProps & { check: NameCheck; onOpenBot(id: string): void }) {
  const { t: tr } = useT()
  const file = useRef<HTMLInputElement>(null)
  const err = nameError(check, d.name)
  const replace = (next: ReturnType<typeof applyTemplate>) => set(next)
  const pickStart = (k: StartKind) => {
    if (k === d.start) return
    if (k === 'clone') return set({ start: 'clone' })
    replace(applyTemplate(d, k, k === 'blank' ? 'empty' : d.templateId === 'empty' ? 'ppc' : d.templateId, data.ownerName))
  }
  const others = (data.profiles ?? []).filter((p) => p.name)
  return (
    <>
      <Seg value={d.start} options={START_KEYS.map((o) => ({ key: o.key, label: tr(o.labelKey) }))} onPick={pickStart} label={undefined} />
      {d.start === 'clone' ? (
        <Field label={tr('bots.wizard.basics.source')} hint={tr('bots.wizard.basics.sourceHint')}>
          <select className="bc-input" aria-label={tr('bots.wizard.basics.source')} value={d.cloneFrom} onChange={(e) => set({ cloneFrom: e.target.value })}>
            <option value="">{tr('bots.wizard.basics.pickBot')}</option>
            {others.map((p) => (
              <option key={p.name} value={p.name}>
                {botLabel(p.isDefault ? MAIN_BOT : p.name, p.displayName)}
              </option>
            ))}
          </select>
        </Field>
      ) : (
        <div className="bc-tpls" role="group" aria-label={tr('bots.wizard.basics.templates')}>
          {BOT_TEMPLATES.map((t) => (
            <button key={t.id} type="button" className="bc-tpl" aria-pressed={d.templateId === t.id} onClick={() => replace(applyTemplate(d, t.id === 'empty' ? 'blank' : 'tpl', t.id, data.ownerName))}>
              <span className="bc-tpl-top">
                <span className="bc-tpl-ico" style={{ background: TEMPLATE_COLOR[t.id] }} aria-hidden>
                  {t.icon}
                </span>
                <b>{tr(t.titleKey)}</b>
              </span>
              <span className="bc-tpl-d">{tr(t.descriptionKey)}</span>
              <span className="bc-tpl-m">{metaOf(t, tr)}</span>
            </button>
          ))}
        </div>
      )}
      <div className="bc-av">
        <span className="bc-av-big" style={{ background: d.color ?? SWATCHES[0] }} aria-hidden>
          {d.image ? <img src={d.image} alt="" /> : (d.name.trim() || '?')[0].toUpperCase()}
        </span>
        <span className="bc-av-col">
          <span className="bc-label">{tr('bots.wizard.basics.avatar')}</span>
          <span className="bc-av-row">
            {SWATCHES.map((c, i) => (
              <button key={c} type="button" className="bc-sw" style={{ background: c }} aria-label={tr('bots.wizard.basics.swatch', { n: i + 1 })} aria-pressed={!d.image && d.color === c} onClick={() => set({ color: c, colorPicked: true, image: null })} />
            ))}
            <span className="bc-av-gap" />
            <Btn size="xs" onClick={() => file.current?.click()}>
              {tr('bots.wizard.basics.pickImage')}
            </Btn>
            <input
              ref={file}
              type="file"
              accept="image/*"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0]
                e.target.value = ''
                if (f) void toAvatarDataUrl(f).then((url) => set({ image: url }), () => undefined)
              }}
            />
          </span>
        </span>
      </div>
      <Field
        label={tr('bots.wizard.basics.name')}
        req
        err={
          err &&
          (check.ok === false && check.reason === 'taken' ? (
            <>
              {tr('bots.nameError.takenLead', { name: d.name.trim() })}
              <button type="button" onClick={() => onOpenBot(check.id)}>
                {tr('bots.nameError.takenLink')}
              </button>
            </>
          ) : (
            err
          ))
        }
        hint={err ? undefined : idLine(check.id)}
      >
        <input
          className={`bc-input${err ? ' is-bad' : ''}`}
          aria-label={tr('bots.wizard.basics.name')}
          aria-invalid={!!err}
          autoFocus
          placeholder={tr('bots.wizard.basics.namePlaceholder')}
          value={d.name}
          onChange={(e) => set({ name: e.target.value })}
        />
      </Field>
      <Field label={tr('bots.wizard.basics.role')} hint={tr('bots.wizard.basics.roleHint')}>
        <input className="bc-input" aria-label={tr('bots.wizard.basics.role')} placeholder={tr('bots.wizard.basics.rolePlaceholder')} value={d.role} onChange={(e) => set({ role: e.target.value })} />
      </Field>
      <Field label={tr('bots.wizard.basics.blurb')}>
        <textarea className="bc-input is-tall" aria-label={tr('bots.wizard.basics.blurb')} placeholder={tr('bots.wizard.basics.blurbPlaceholder')} value={d.blurb} onChange={(e) => set({ blurb: e.target.value })} />
      </Field>
    </>
  )
}
