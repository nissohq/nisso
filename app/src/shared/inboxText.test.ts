// @vitest-environment node
import { expect, test } from 'vitest'
import type { InboxItem } from './inbox'
import { choicesOf, previewOf, reasonOf, senderOf, subjectOf } from './inboxText'

const it = (o: Partial<InboxItem>): InboxItem => ({ key: 'k', kind: 'approval', title: 'Address', who: 'alfa', at: 1, ...o })
const ask = (expectsAnswer: boolean, extra = {}) => ({ askId: 'a', question: 'Go ahead?', expectsAnswer, profile: 'alfa', ...extra })

test('reasonOf covers every kind', () => {
  expect(reasonOf(it({ kind: 'ask', ask: ask(true) }))).toBe('Asks you')
  expect(reasonOf(it({ kind: 'ask', ask: ask(false) }))).toBe('Messaged you')
  expect(reasonOf(it({ kind: 'blocked' }))).toBe('Asks you')
  expect(reasonOf(it({ kind: 'chat-approval', request: { method: 'clarify' } }))).toBe('Asks you')
  expect(reasonOf(it({ kind: 'chat-approval', request: { method: 'approval' } }))).toBe('Waiting for your approval')
  expect(reasonOf(it({ kind: 'approval' }))).toBe('Waiting for your approval')
  expect(reasonOf(it({ kind: 'stuck' }))).toBe('Stuck')
  expect(reasonOf(it({ kind: 'failed' }))).toBe('Reported a failure')
  expect(reasonOf(it({ kind: 'done' }))).toBe('Finished')
  expect(reasonOf(it({ kind: 'cron' }))).toBe('Scheduled result')
  expect(reasonOf(it({ kind: 'skill' }))).toBe('Learned a new skill')
})

test('subjectOf is the thread: the question, the task / job title, never a kind label or a raw id', () => {
  expect(subjectOf(it({ kind: 'ask', ask: ask(true, { question: 'First line\nSecond' }) }))).toBe('First line')
  expect(
    subjectOf(it({ kind: 'chat-approval', request: { method: 'clarify', questions: [{ id: 'q', question: 'Which one?' }] } }))
  ).toBe('Which one?')
  expect(subjectOf(it({ kind: 'stuck', title: 'Monthly report', stuck: { kind: 'repeated_failures', severity: 'error', detail: '', status: '', more: 0 } }))).toBe('Monthly report')
  expect(subjectOf(it({ title: 'PeldaCeg W49', summary: 'Two articles are done.' }))).toBe('PeldaCeg W49')
  expect(subjectOf(it({ kind: 'cron', who: 'cron', jobId: 'j1', title: 'Weekly report', summary: '# Cron Job: x\nDone' }))).toBe('Weekly report')
  // The store falls back to the task id when the title lookup failed; a cron job without a name has its id.
  expect(subjectOf(it({ kind: 'blocked', taskId: 't_ab12', title: 't_ab12', summary: 'The **staging** key is needed.\nOther' }))).toBe('The staging key is needed.')
  expect(subjectOf(it({ kind: 'failed', who: 'cron', jobId: 'cron_x1', title: 'cron_x1', summary: 'Error: the calendar API did not answer.' }))).toBe('Error: the calendar API did not answer.')
  expect(subjectOf(it({ kind: 'blocked', taskId: 't1', title: '', summary: '' }))).toBe('t1')
  expect(subjectOf(it({ title: 'x'.repeat(300) })).length).toBeLessThanOrEqual(140)
})

test('previewOf is the message line under the subject, cleaned, and never repeats it', () => {
  expect(previewOf(it({ summary: '# Cron Job: x\n**Big** `code` _text_\n\nanother row' }))).toBe('Big code text another row')
  expect(previewOf(it({ title: 'Address', summary: 'Address' }))).toBeNull()
  expect(previewOf(it({ summary: '' }))).toBeNull()
  expect(previewOf(it({ summary: 'x'.repeat(300) }))?.length).toBeLessThanOrEqual(140)
  // Questions show their choices instead; a multi-line question previews the rest.
  expect(previewOf(it({ kind: 'ask', ask: ask(true, { question: 'Go ahead?', options: [{ label: 'Yes' }] }) }))).toBeNull()
  expect(previewOf(it({ kind: 'ask', ask: ask(true, { question: 'May it go?\nThe campaign starts tomorrow.' }) }))).toBe('The campaign starts tomorrow.')
  expect(previewOf(it({ kind: 'ask', title: 'The report is done.', ask: ask(false, { question: 'The report is done.\nThree campaigns got worse.' }) }))).toBe('Three campaigns got worse.')
  expect(
    previewOf(it({ kind: 'stuck', title: 'Monthly report', stuck: { kind: 'repeated_failures', severity: 'error', detail: 'Crashed three times', status: '', more: 0 } }))
  ).toBe('Repeated failure: Crashed three times')
  expect(previewOf(it({ kind: 'skill', title: 'ad-copy', skill: { name: 'ad-copy', action: 'created' } }))).toBe('Created a new skill')
  expect(previewOf(it({ kind: 'skill', title: 'ad-copy', skill: { name: 'ad-copy', action: 'updated' } }))).toBe('Updated this skill')
})

test('choicesOf joins options and marks the recommended one', () => {
  expect(choicesOf(it({ kind: 'ask', ask: ask(true, { options: [{ label: 'Yes' }, { label: 'No', recommended: true }] }) }))).toBe('Yes / No (recommended)')
  expect(
    choicesOf(it({ kind: 'chat-approval', request: { method: 'clarify', questions: [{ id: 'q', question: '?', options: [{ label: 'A' }, { label: 'B' }] }] } }))
  ).toBe('A / B')
  expect(choicesOf(it({}))).toBeNull()
})

test('senderOf', () => {
  expect(senderOf(it({ kind: 'cron', who: 'cron' }), (n) => n.toUpperCase())).toBe('Scheduled job')
  expect(senderOf(it({}), (n) => n.toUpperCase())).toBe('ALFA')
  expect(senderOf(it({ kind: 'chat-approval', who: 'share-0123456789abcdef', guest: { name: 'Anna', bot: 'Kira' } }), (n) => n)).toBe('Anna · Kira')
})

test('a stuck task with no usable title reads as its diagnosis, with the detail as preview', () => {
  const stuck = it({ kind: 'stuck', taskId: 't_9', title: 't_9', stuck: { kind: 'stale_running', severity: 'error', detail: 'No sign of life', status: '', more: 0 } })
  expect(subjectOf(stuck)).toBe('Stuck run: no heartbeat')
  expect(previewOf(stuck)).toBe('No sign of life')
})

test('an unknown stuck kind never shows the generic "Stuck task"', () => {
  const stuck = it({ kind: 'stuck', title: 'Price list', stuck: { kind: 'ready_stuck', severity: 'error', detail: 'It does not start', status: '', more: 0 } })
  expect(previewOf(stuck)).toBe('It does not start')
  expect(subjectOf({ ...stuck, title: '' })).toBe('It does not start')
})

test('a long text of a bot shows its headline in the row, not its first 140 letters', () => {
  const refused =
    'ask_owner failed twice ("Looking up the task failed"), so this is the question itself. Daily pack 2026-12-19: tick what can go out. ' +
    'Full texts: ~/Documents/daily/2026-12-19.md. To change something, change it in the file. R1 Reddit r/AI_Agents: undo-based approval line | R2 Reddit r/AI_Agents: rules that stuck.'
  expect(previewOf(it({ kind: 'blocked', title: 'Daily pack', summary: refused }))).toBe('Daily pack 2026-12-19: tick what can go out.')
  const message =
    'Nisso posting 15:00: R3 is out, X1 and R1 went out in the morning. I left R2 out, because the text does not match the thread, and the OP already said the point. ' +
    'If you want, Bard rewrites it, or we leave it, but then nothing goes to Reddit today and a new pack comes tomorrow.'
  expect(subjectOf(it({ kind: 'ask', ask: ask(false, { question: message }) }))).toBe('Nisso posting 15:00: R3 is out, X1 and R1 went out in the morning.')
})
