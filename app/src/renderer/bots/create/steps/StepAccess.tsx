import { useState } from 'react'
import { templateById, WIZARD_TOOLSETS } from '../../../../shared/bot-templates'
import { skillCount } from '../draft'
import { Btn, Head, Row, Rows, Switch } from '../ui'
import type { StepProps } from './types'
import { useT } from '../../../i18n/I18nProvider'

const FOR_KEYS: Record<string, string> = { ppc: 'bots.wizard.access.for.ppc', writer: 'bots.wizard.access.for.writer', research: 'bots.wizard.access.for.research', fin: 'bots.wizard.access.for.fin' }

const mcpDesc = (s: { transport: string; url: string | null; command: string | null }): string => (s.url ? s.url.replace(/^https?:\/\//, '') : s.command ? s.command.split('/').pop() ?? s.command : s.transport)

export function StepAccess({ d, set, data }: StepProps) {
  const { t: tr } = useT()
  const [picking, setPicking] = useState(false)
  const t = templateById(d.templateId)
  const all = data.skills?.length ?? 0
  const kept = d.keepSkills ?? []
  const on = skillCount(d, all)
  const rest = Math.max(0, all - kept.length)
  const ts = (name: string, v: boolean) => set({ toolsets: { ...d.toolsets, [name]: v } })
  const toggleSkill = (name: string) => {
    const cur = d.keepSkills ?? (data.skills ?? []).map((s) => s.name)
    set({ keepSkills: cur.includes(name) ? cur.filter((n) => n !== name) : [...cur, name], allSkills: false })
  }
  return (
    <>
      <Head
        title={tr('bots.wizard.step.access')}
        desc={
          d.start === 'clone' || d.templateId === 'empty'
            ? tr('bots.wizard.access.descPlain')
            : tr('bots.wizard.access.descTemplate', { who: Object.hasOwn(FOR_KEYS, t.id) ? tr(FOR_KEYS[t.id]) : tr('bots.wizard.access.for.other') })
        }
      />
      <Rows title={tr('bots.wizard.access.tools')}>
        {WIZARD_TOOLSETS.map((x) => (
          <Row key={x.name} ico={x.icon} label={tr(x.labelKey)} desc={x.descKey ? tr(x.descKey) : undefined} end={<Switch on={!!d.toolsets[x.name]} label={tr(x.labelKey)} onChange={(v) => ts(x.name, v)} />} />
        ))}
        <Row
          ico="✎"
          label={tr('bots.wizard.access.docWrite')}
          desc={tr('bots.wizard.access.docWriteDesc')}
          end={<Switch on={d.docWrite} label={tr('bots.wizard.access.docWrite')} onChange={(v) => set({ docWrite: v })} />}
        />
      </Rows>
      <Rows title={tr('bots.wizard.access.skills')}>
        <Row
          label={d.keepSkills === null || d.allSkills ? tr('bots.wizard.access.allSkillsOn') : tr('bots.wizard.access.skillsOn', { count: on })}
          desc={d.keepSkills === null || d.allSkills ? (d.start === 'clone' ? tr('bots.wizard.access.sameAsSource') : tr('bots.wizard.access.sameAsAssistant')) : kept.join(', ') || tr('bots.wizard.access.none')}
          end={
            <Btn size="xs" onClick={() => setPicking(!picking)}>
              {picking ? tr('bots.wizard.access.done') : tr('bots.wizard.access.pick')}
            </Btn>
          }
        />
        {picking && (
          <div className="bc-skill-pick">
            {(data.skills ?? []).map((s) => {
              const sel = d.keepSkills === null || d.allSkills || kept.includes(s.name)
              return <Row key={s.name} label={s.name} desc={s.description || undefined} end={<Switch on={sel} label={s.name} onChange={() => toggleSkill(s.name)} />} />
            })}
          </div>
        )}
        {d.keepSkills !== null && (
          <Row
            label={tr('bots.wizard.access.otherSkills')}
            desc={d.allSkills ? tr('bots.wizard.access.allStayOn') : tr('bots.wizard.access.restOff', { count: rest })}
            end={<Switch on={d.allSkills} label={tr('bots.wizard.access.otherSkills')} onChange={(v) => set({ allSkills: v })} />}
          />
        )}
      </Rows>
      {data.mcp && data.mcp.length > 0 && (
        <Rows title={tr('bots.wizard.access.mcp')}>
          {data.mcp.map((s) => (
            <Row key={s.name} ico="⌁" label={s.name} desc={mcpDesc(s)} end={<Switch on={!!d.mcp[s.name]} label={s.name} onChange={(v) => set({ mcp: { ...d.mcp, [s.name]: v } })} />} />
          ))}
        </Rows>
      )}
      <Rows title={tr('bots.wizard.access.keys')}>
        <Row
          label={tr('bots.wizard.access.shared')}
          desc={tr('bots.wizard.access.sharedDesc')}
          end={<Switch on={d.shareKeys} label={tr('bots.wizard.access.shared')} onChange={(v) => set({ shareKeys: v })} />}
        />
      </Rows>
    </>
  )
}
