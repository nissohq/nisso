import { templateById, WIZARD_TOOLSETS } from '../../../../shared/bot-templates'
import { channelOn, deliverOf, EFFORT_LABEL_KEYS, mcpOn, routineOn, skillCount, sourceLabel, whenShort, type ModelRef } from '../draft'
import { Btn, Head, Note, Row, Rows } from '../ui'
import type { StepProps } from './types'
import { useT } from '../../../i18n/I18nProvider'

export function StepSummary({ d, data, id, model, go }: StepProps & { id: string; model: ModelRef | null; go(step: number): void }) {
  const { t: tr } = useT()
  const name = d.name.trim()
  const t = templateById(d.templateId)
  const lines = d.soul?.split('\n').length ?? 0
  const soul =
    d.soul === null
      ? tr('bots.create.defaultSoul')
      : tr(d.start === 'clone' ? 'bots.wizard.summary.soulCopied' : 'bots.wizard.summary.soulTemplate', { count: lines, edited: d.soulEdited ? tr('bots.wizard.summary.edited') : '' })
  const m = model ?? data.defaultModel
  const effort = tr(EFFORT_LABEL_KEYS[d.effort]).toLowerCase()
  const modelDesc = m ? tr('bots.wizard.summary.model', { model: m.model, provider: data.providerNames[m.provider] ?? m.provider, effort }) : tr('bots.wizard.summary.modelAssistant', { effort })
  const tools = [...WIZARD_TOOLSETS.filter((x) => d.toolsets[x.name]).map((x) => tr(x.labelKey)), ...(d.docWrite ? [tr('bots.wizard.access.docWrite')] : [])]
  const mcps = mcpOn(d)
  const access = [
    tools.length ? tools.join(', ') : tr('bots.wizard.summary.noTools'),
    d.keepSkills === null || d.allSkills ? tr('bots.wizard.summary.allSkills') : tr('bots.wizard.tplMeta.skills', { count: skillCount(d, data.skills?.length ?? 0) }),
    mcps.length ? tr('bots.wizard.summary.mcp', { list: mcps.join(', ') }) : tr('bots.wizard.summary.noMcp'),
    d.shareKeys ? tr('bots.wizard.summary.keysShared') : tr('bots.wizard.summary.keysEmpty')
  ].join(' · ')
  const tg = channelOn(d)
  const who = d.allowedUsers.trim() ? tr('bots.wizard.summary.onlyUsers', { users: d.allowedUsers.split(',').map((s) => s.trim()).filter(Boolean).join(', ') }) : tr('bots.wizard.summary.noAllowlist')
  const routine = routineOn(d)
  const link = (i: number, label = tr('bots.wizard.summary.change')) => (
    <Btn kind="link" size="sm" onClick={() => go(i)}>
      {label}
    </Btn>
  )
  const role = [d.role.trim(), d.start === 'clone' ? sourceLabel(d) : t.id === 'empty' ? tr('bots.wizard.summary.blank') : tr('bots.wizard.summary.fromTemplate', { template: tr(t.titleKey) })].filter(Boolean).join(' · ')
  return (
    <>
      <Head title={tr('bots.wizard.step.summary')} desc={tr('bots.wizard.summary.desc')} />
      <Rows>
        <Row av={{ color: d.color ?? 'var(--accent-blue)', ini: (name || '?')[0].toUpperCase(), image: d.image }} label={name} desc={role} end={link(0)} />
        <Row ico="✎" label={tr('bots.wizard.step.personality')} desc={soul} end={link(1)} />
        <Row ico="◈" label={tr('bots.wizard.step.model')} desc={modelDesc} end={link(2)} />
        <Row ico="▣" label={tr('bots.wizard.step.access')} desc={access} end={link(3)} />
        {tg ? (
          <Row ico="✈" label={tr('bots.wizard.step.channel')} desc={`Telegram · ${who}`} end={link(4)} />
        ) : (
          <Row ico="✈" label={tr('bots.wizard.step.channel')} dim desc={tr('bots.wizard.summary.channelSkipped')} end={link(4, tr('bots.wizard.summary.setUp'))} />
        )}
        {routine ? (
          <Row ico="◷" label={tr('bots.wizard.summary.routine')} desc={`${d.routineName.trim()} · ${whenShort(d)} · ${deliverOf(d) === 'telegram' ? tr('bots.wizard.routine.runsTelegram') : tr('bots.wizard.summary.toRuns')}`} end={link(5)} />
        ) : (
          <Row ico="◷" label={tr('bots.wizard.summary.routine')} dim desc={tr('bots.wizard.rail.skipped')} end={link(5, tr('bots.wizard.summary.setUp'))} />
        )}
      </Rows>
      <Note>
        {tg
          ? tr('bots.wizard.summary.noteTelegram', { id, name })
          : tr(routine ? 'bots.wizard.summary.noteRoutine' : 'bots.wizard.summary.notePlain', { id })}
      </Note>
    </>
  )
}
