import { useState } from 'react'
import { soulFor, templateById } from '../../../../shared/bot-templates'
import { Btn, Head } from '../ui'
import type { StepProps } from './types'
import { useT } from '../../../i18n/I18nProvider'

export function StepSoul({ d, set, data }: StepProps) {
  const { t: tr } = useT()
  const [big, setBig] = useState(false)
  const t = templateById(d.templateId)
  const fromTemplate = () => (d.start === 'clone' ? data.sourceSoul : t.soul === null ? null : soulFor(t, d.name.trim(), data.ownerName))
  const edited = d.soulEdited ? tr('bots.wizard.soul.edited') : ''
  const tag =
    d.soul === null
      ? tr('bots.create.defaultSoul')
      : d.start === 'clone'
        ? tr('bots.wizard.soul.copyTag', { name: d.cloneFrom || tr('bots.wizard.soul.copy'), edited })
        : tr('bots.wizard.soul.templateTag', { template: tr(t.titleKey), edited })
  return (
    <>
      <Head
        title={tr('bots.wizard.soul.title')}
        desc={
          d.soul === null
            ? tr('bots.wizard.soul.descEmpty')
            : tr('bots.wizard.soul.descTemplate')
        }
      />
      <div className={`bc-editor${big ? ' is-big' : ''}`}>
        <div className="bc-editor-head">
          <span className="bc-mono">SOUL.md</span>
          <span className="bc-chip is-blue">{tag}</span>
          <span className="bc-flex" />
          <span>Markdown</span>
        </div>
        <textarea
          aria-label="SOUL.md"
          spellCheck={false}
          placeholder={tr('bots.wizard.soul.placeholder')}
          value={d.soul ?? ''}
          onChange={(e) => set({ soul: e.target.value === '' ? null : e.target.value, soulEdited: true })}
        />
      </div>
      <div className="bc-acts">
        <Btn size="xs" onClick={() => set({ soul: fromTemplate(), soulEdited: false })}>
          {tr('bots.wizard.soul.restore')}
        </Btn>
        <Btn size="xs" onClick={() => set({ soul: null, soulEdited: true })}>
          {tr('bots.wizard.soul.clear')}
        </Btn>
        <Btn size="xs" onClick={() => setBig(!big)}>
          {big ? tr('bots.wizard.soul.smaller') : tr('bots.wizard.soul.bigger')}
        </Btn>
      </div>
    </>
  )
}
