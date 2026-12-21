import fs from 'node:fs'
import path from 'node:path'
import { SIGNAL_FENCE } from '../../shared/signals'
import type { Lang } from '../../shared/i18n'
import { currentBotsAnswerQuestions, currentLanguage, currentOwnerName } from '../prefs'
import { englishLanguageName, uiNames } from '../reply-language'
import { IDENTITY } from '../../shared/identity'
import { APP_NAMES } from '../../shared/coexist'

const F = '```' + SIGNAL_FENCE

/** The skill folder / frontmatter name the bots load. */
export const SIGNAL_SKILL = APP_NAMES.signalSkill

/**
 * SKILL.md of the inbox-signals skill, in English. `owner` is the owner's name and `lang` the language the
 * one-sentence reason is written in; the inbox page is named as the owner sees it in the UI. `botsAnswer`: bots answer each
 * other's questions (Settings › General); off, the text says nothing of it.
 */
export function inboxSignalsSkillMd(owner: string = currentOwnerName(), lang: Lang = currentLanguage(), botsAnswer: boolean = currentBotsAnswerQuestions()): string {
  const needsYou = uiNames.needsYou()
  const language = englishLanguageName(lang)
  const askOwnerWithTask = `Call \`ask_owner\` with the \`task_id\` (and the \`board\` if you know it), then block the task the same way as above (\`hermes kanban block <task_id> --kind needs_input\`, with a one-sentence reason), but the signal is this one, with the ask_id you got from \`ask_owner\` in place of ASK_ID:`
  // On: the call comes first all the same. Only the app knows whether a bot can answer: a task given from a messaging channel
  // or by a scheduled run has nobody else to ask, and a second plain block there would not stay with the owner.
  const questionIntro = botsAnswer
    ? `Always call \`ask_owner\` with the \`task_id\` first, also when a bot gave you the task. Its reply says who can answer.

If it is refused, first fix what the error names and call it again. If it is still refused (also when you have reached the limit), block the task with the question itself in plain text, without a signal: \`hermes kanban block <task_id> --kind needs_input '<your question in ${language}>'\`. Write that reason as the card that ${owner} reads (see "Writing for ${owner}"), never the error you got. The bot that gave you the task reads it first and answers it, or passes it on to ${owner}. Only if you really need a password, key, token or code, block with its signal above instead.

To pass on the question of a task that you gave to another bot, call it with the \`task_id\` of that task, and do not block or unblock that task.

If you get an ask_id for your own task, ${owner} has the question. Block the task the same way as above (\`hermes kanban block <task_id> --kind needs_input\`, with a one-sentence reason), but the signal is this one, with the ask_id in place of ASK_ID:`
    : askOwnerWithTask
  const notForTasks = botsAnswer ? ' For a question during a task, see "Question during a task".' : ''
  return `---
name: ${SIGNAL_SKILL}
description: Use it when you run into a situation that needs a missing login key, missing access or a 2FA code (no password/API key in the vault, no permission for a system, the site asks for a 2FA code). Use it also when you need ${owner}'s decision or information, or it is worth telling them about something. In that case signal ${IDENTITY.productName} (by blocking the task or with the message_owner / ask_owner tool), do not guess and do not ask in the chat.
---

# ${needsYou} signals (inbox signals)

If during the work a login key or an access is missing, or a site asks for a 2FA code, do not keep trying, and do not make up data. Block the task with a machine-readable signal; ${IDENTITY.productName} recognises it and shows it to the owner on the "${needsYou}" page.

## What to do

1. Run the block. The argument is ONE single-quoted, multi-line text with real line breaks: the first line is one sentence in ${language} (why you got stuck), then an empty line, then the signal block:

   hermes kanban block <task_id> --kind needs_input '<one-sentence reason in ${language}, written to ${owner}>

${F}
{json}
\`\`\`'

2. If you have no running task (no <task_id>), first create one, then block that:

   hermes kanban create '<short title>' --assignee <your own profile name>

3. After the block, move on to other work. Do not wait for the answer: the owner fills it in on the ${needsYou} page, and the task continues from there.

## The JSON of the signal

The language of the block is exactly \`${SIGNAL_FENCE}\`, its content is a single JSON object, one of the three types.

Missing login key in the vault:

${F}
{"type": "vault-key", "origin": "https://example.com", "reason": "I need to log in to the invoicing system for the monthly statement."}
\`\`\`

Missing access to a system or folder:

${F}
{"type": "access", "target": "Google Analytics, example.com property", "reason": "I have no read permission for the traffic data."}
\`\`\`

A 2FA code is needed to log in:

${F}
{"type": "2fa", "origin": "https://example.com"}
\`\`\`

## Writing for ${owner}

Every question, message and block reason becomes a card on the ${needsYou} page. ${owner} reads only the card, not your task, your conversation or your files, so:

- Write in ${language}, to ${owner} (not to another bot: a note for a bot goes into a task comment).
- The first sentence is the headline: the question itself, or what happened. It makes sense without opening anything.
- Then at most two sentences of background: what is missing, and what each answer leads to.
- Long text (drafts, lists, reports) goes into a file; name its path (\`details\` in \`ask_owner\`).
- Never tool names, task or question ids, signals or error messages. Name a task by its title.
- Ask only what ${owner} has to decide. A report of finished work is a \`message_owner\`, not a block.

## When to use which

- \`message_owner\`: information, you do not expect an answer (finished work, a warning, useful information).
- \`ask_owner\`: you need a decision or data from ${owner}. Give 2–6 options if you can, and mark the suggested one with \`recommended\`. Say in \`why\` what is missing and why the answer matters, in one or two sentences. NEVER ask for a secret (password, key, token) with \`ask_owner\`.${notForTasks}
- Kanban block with a signal (above): missing key, access, 2FA.

## Question during a task

${questionIntro}

${F}
{"type": "ask", "ask_id": "ASK_ID"}
\`\`\`

The answer arrives as a comment on the task, and the task goes to ready by itself.

## Question without a task

The answer comes as a message into the conversation that you asked from. If you asked from a scheduled run, or the message could not arrive, call \`get_owner_answer\` without an id on your next run: you get every answer you have not got yet.

## Limit

- At most 10 \`message_owner\` + \`ask_owner\` calls per hour.
- A task has one question at a time; a newer one overwrites the old one.
- The answer "closed without an answer" means: decide as you best see fit.

## Rules

- Quoting: always single quotes ('), with real line breaks. Never use double quotes or \\n notation in the command, because the shell breaks it. The reason and the JSON cannot contain a single quote ('); if needed, rephrase.
- The origin must be a full address (https://...), without a path.
- Never write a password, key or code into the signal or the reason.
- One block, one signal. If several things are missing, block a separate task for each.
`
}

type Fsx = Pick<typeof fs, 'readdirSync' | 'existsSync' | 'readFileSync' | 'writeFileSync' | 'mkdirSync'> & Partial<Pick<typeof fs, 'rmSync'>>

/** The package-12 skill folder name. Removed only when its SKILL.md frontmatter `name:` is exactly this. */
const LEGACY_SKILL = 'ram-var-jelzesek'

function ownsLegacy(file: string, fsx: Fsx): boolean {
  if (!fsx.existsSync(file)) return false
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(fsx.readFileSync(file, 'utf8')))
  const name = fm ? /^name:[ \t]*(.+?)[ \t]*$/m.exec(fm[1]) : null
  return name?.[1] === LEGACY_SKILL
}

function removeLegacy(dir: string, fsx: Fsx): void {
  try {
    if (ownsLegacy(path.join(dir, 'SKILL.md'), fsx)) (fsx.rmSync ?? fs.rmSync)(dir, { recursive: true, force: true })
  } catch (e) {
    console.error('Legacy skill removal failed:', dir, e)
  }
}

/** Writes the inbox-signals skill into ~/.hermes/skills and every profile's skills. The app's only write under ~/.hermes. */
export function installInboxSignalsSkill(engineHome: string, fsx: Fsx = fs, md: string = inboxSignalsSkillMd()): { written: string[] } {
  const written: string[] = []
  if (!fsx.existsSync(engineHome)) return { written }
  const targets = [path.join(engineHome, 'skills')]
  const profiles = path.join(engineHome, 'profiles')
  try {
    if (fsx.existsSync(profiles)) {
      for (const name of fsx.readdirSync(profiles)) {
        if (name.startsWith('.')) continue
        try {
          if (fs.statSync(path.join(profiles, name)).isDirectory()) targets.push(path.join(profiles, name, 'skills'))
        } catch { /* unreadable entry: skip */ }
      }
    }
  } catch (e) {
    console.error('Signal skill: profiles unreadable:', e)
  }
  for (const t of targets) {
    removeLegacy(path.join(t, LEGACY_SKILL), fsx)
    const dir = path.join(t, SIGNAL_SKILL)
    const file = path.join(dir, 'SKILL.md')
    try {
      if (fsx.existsSync(file) && fsx.readFileSync(file, 'utf8') === md) continue
      fsx.mkdirSync(dir, { recursive: true })
      fsx.writeFileSync(file, md)
      written.push(file)
    } catch (e) {
      console.error('Signal skill write failed:', file, e)
    }
  }
  return { written }
}
