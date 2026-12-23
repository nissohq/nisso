import type { TeamTemplateId, Tone } from './onboarding'

/**
 * A VPS with a Nisso of its own ("from scratch"): nothing goes between it and this Mac but what the owner does on its
 * page. It has no screen, so its first setup is done from here (`brain-cli own <op>` over the app's SSH).
 */
export const OWN_VPS_OPS = ['state', 'choices', 'key', 'use', 'device', 'poll', 'assistant', 'bot'] as const
export type OwnVpsOp = (typeof OWN_VPS_OPS)[number]

export interface OwnVpsBot {
  id: string
  name: string
  about: string
}

export interface OwnVpsState {
  owner: string
  /** The main assistant; `ready` once it was saved here. */
  assistant: { name: string; tone: Tone; business: string; ready: boolean }
  model: { provider: string; model: string } | null
  /** Beside the main assistant. */
  bots: OwnVpsBot[]
}

export interface OwnAssistantInput {
  owner: string
  name: string
  tone: Tone
  business: string
}

/** A ready-made team member, or one of the owner's own words. */
export type OwnBotInput = { template: TeamTemplateId } | { name: string; about: string }
