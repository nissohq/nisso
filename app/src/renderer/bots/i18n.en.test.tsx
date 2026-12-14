import { render, screen, within } from '@testing-library/react'
import { toolsetDesc, toolsetLabel } from '../../shared/bot-templates'
import { createI18n } from '../../shared/i18n'
import { setErrorTranslator, type ErrorT } from '../../shared/i18n/errors'
import { I18nProvider } from '../i18n/I18nProvider'
import { EMPTY_META, metaLine, statusLine } from './list/botRows'
import { durationLabel } from './page/sections/runs'
import { SectionNav } from './page/SectionNav'

// The suite runs in Hungarian; this file renders the bots area under English.
const en = createI18n('en', { react: false })
const t: ErrorT = (k, o) => en.t(k, o) as string

beforeAll(() => setErrorTranslator(t))
afterAll(() => {
  setErrorTranslator(null)
  createI18n('hu')
})

test('the bot page nav reads in English', () => {
  render(
    <I18nProvider lang="en">
      <SectionNav section="tools" onSelect={() => {}} counts={{ conversations: 3 }} dots={{}} />
    </I18nProvider>
  )
  const nav = screen.getByRole('navigation', { name: 'Bot sections' })
  expect(within(nav).getByText('Settings')).toBeInTheDocument()
  expect(within(nav).getByText('Conversations')).toBeInTheDocument()
  expect(within(nav).getByText('Scheduled jobs')).toBeInTheDocument()
})

test('list rows and helpers read in English', () => {
  expect(metaLine({ ...EMPTY_META, model: 'm', channels: [], cron: 2, cost: 5.8 })).toBe('m · no channel · 2 scheduled · $5.80 this week')
  expect(statusLine({ group: 'stuck', task: 'Draft', meta: EMPTY_META, life: undefined }).text).toBe('Stuck: Draft')
  expect(statusLine({ group: 'idle', meta: EMPTY_META, life: undefined }).text).toBe('Idle · has not run yet')
  expect(durationLabel(220)).toBe('3m 40s')
  expect(toolsetLabel('web')).not.toMatch(/[áéíóöőúüű]/)
  expect(toolsetDesc('nope')).toBe('')
})
