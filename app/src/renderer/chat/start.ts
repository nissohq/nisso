/** What a new conversation opens with, besides its first message (set by the Home's composer). */
export interface ChatStart {
  /** Files already uploaded to the host, sent with the first message. */
  files?: { name: string; path: string }[]
  /** The model picked for the conversation; absent = the bot's own. */
  model?: string
  /** The first message is an engine `/command` or skill, to be run and not sent as text. */
  command?: boolean
  /** The project that the conversation is linked to when it is first stored. */
  project?: string
  /** Where what was dictated for it before it was started belongs (dictation/takes.ts); absent = nothing was. */
  dictation?: string
}
