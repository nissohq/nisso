import { useEffect, useState } from 'react'
import type { AdminProfile, AdminSkill, McpServer, Toolset } from '../../../shared/admin'
import { APP_MCP, type ModelRef } from './draft'

export interface WizardData {
  /** null = not loaded (or unavailable). */
  profiles: AdminProfile[] | null
  defaultModel: ModelRef | null
  models: ModelRef[]
  providerNames: Record<string, string>
  /** Skills and MCP servers of the source profile (default, or the bot being copied). */
  skills: AdminSkill[] | null
  mcp: McpServer[] | null
  /** The source's SOUL.md when copying a bot. */
  sourceSoul: string | null
  /** The copied bot's toolsets and model (clone only). */
  sourceToolsets: Toolset[] | null
  sourceModel: ModelRef | null
  /** The engine's Telegram allowlist (prefills "Who can write to it"). */
  allowedUsers: string
  /** The owner's name from the app prefs (goes into a template SOUL); '' until it arrives. */
  ownerName: string
}

const EMPTY: WizardData = { profiles: null, defaultModel: null, models: [], providerNames: {}, skills: null, mcp: null, sourceSoul: null, sourceToolsets: null, sourceModel: null, allowedUsers: '', ownerName: '' }

const quiet = <T,>(p: Promise<T>): Promise<T | null> => Promise.resolve(p).then((v) => v, () => null)

/** Everything the wizard reads, once per open; the source-dependent part again when the copied bot changes. */
export function useWizardData(open: boolean, source: string): WizardData {
  const [d, setD] = useState<WizardData>(EMPTY)
  useEffect(() => {
    if (!open) return
    let live = true
    const h = window.nisso
    void Promise.all([
      quiet(h.adminProfiles()),
      quiet(h.adminModelInfo('default')),
      quiet(h.adminModelOptions('default')),
      quiet(h.adminMessagingPlatforms('default')),
      quiet(Promise.resolve(h.getAppPrefs?.()))
    ]).then(
      ([profiles, info, opts, platforms, prefs]) => {
        if (!live) return
        const tg = platforms?.find((p) => p.id === 'telegram')
        const allowed = tg?.envVars.find((v) => v.key === 'TELEGRAM_ALLOWED_USERS')?.value ?? ''
        setD((cur) => ({
          ...cur,
          profiles: profiles ?? null,
          defaultModel: info?.model ? { provider: info.provider, model: info.model } : null,
          models: (opts?.providers ?? []).flatMap((p) => p.models.map((m) => ({ provider: p.slug, model: m }))),
          providerNames: Object.fromEntries((opts?.providers ?? []).map((p) => [p.slug, p.name])),
          allowedUsers: allowed,
          ownerName: prefs?.ownerName ?? ''
        }))
      }
    )
    return () => {
      live = false
    }
  }, [open])
  useEffect(() => {
    if (!open) return
    let live = true
    const h = window.nisso
    const src = source || 'default'
    void Promise.all([
      quiet(h.adminSkills(src)),
      quiet(h.adminMcpServers(src)),
      source ? quiet(h.adminSoul(source)) : Promise.resolve(null),
      source ? quiet(h.adminToolsets(source)) : Promise.resolve(null),
      source ? quiet(h.adminModelInfo(source)) : Promise.resolve(null)
    ]).then(([skills, mcp, soul, toolsets, model]) => {
      if (!live) return
      setD((cur) => ({
        ...cur,
        skills: skills ?? null,
        mcp: (mcp ?? null)?.filter((s) => s.name !== APP_MCP && s.source !== 'plugin') ?? null,
        sourceSoul: soul && soul.exists ? soul.content : null,
        sourceToolsets: toolsets ?? null,
        sourceModel: model?.model ? { provider: model.provider, model: model.model } : null
      }))
    })
    return () => {
      live = false
    }
  }, [open, source])
  return d
}
