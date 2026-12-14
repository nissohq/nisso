/// <reference types="vite/client" />
// The owner's private overlay: values of one particular install (his own skills, MCP servers and folder names in the
// bot templates and examples) that the public tree does not carry. It lives in `owner-overlay.private.ts` next to this
// file, which the public export drops (`**/*.private.*`); without it every value falls back to the neutral default.
import type { BotTemplate } from './bots'

export interface OwnerOverlay {
  /** Per template id: fields that replace the template's own (whole arrays, so their order is the overlay's). */
  botTemplates?: Partial<Record<BotTemplate['id'], Partial<Pick<BotTemplate, 'keepSkills' | 'mcpServers'>>>>
  /** The slug of the legacy inbox tool aliases (`ask_<slug>`, …): wins over prefs and derivation, always. */
  toolAliasSlug?: string
  /** The project folder in the doc tools' example path (`~/Documents/Nisso/<project>/marketing/plan.md`). */
  docExampleProject?: string
}

const found = import.meta.glob<{ default: OwnerOverlay }>('./owner-overlay.private.ts', { eager: true })

export const OWNER_OVERLAY: OwnerOverlay = Object.values(found)[0]?.default ?? {}
