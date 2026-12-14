import { readPackManifest } from '../../main/engine/pack-manifest'
import type { BuiltinLayout } from '../../main/engine/paths'
import { readEngineState } from '../../main/engine/state'
import { SYNC_PROTOCOL, type SkewReason, type SyncVersion } from '../../shared/sync'

/**
 * The running core pack's id (the same rule as the move's `packId`): the installed one on the Mac, the fixed
 * engine-pack dir's on the VPS, else 'none'.
 */
export function corePackId(layout: BuiltinLayout, packDir?: string): string {
  try {
    const active = readEngineState(layout).core.active
    if (active) return active
  } catch {
    /* no engine state yet */
  }
  if (!packDir) return 'none'
  try {
    return readPackManifest(packDir).id
  } catch {
    return 'none'
  }
}

export function syncVersion(o: { app: string; core: string }): SyncVersion {
  return { protocol: SYNC_PROTOCOL, app: o.app, core: o.core }
}

/**
 * §12: a protocol mismatch or a core pack mismatch (the engine migrates config.yaml by `_config_version`) pauses the sync
 * on both sides. App versions that differ only in the UI keep syncing. A side with no core pack yet ('none') does not
 * count as a mismatch: it cannot run the engine, so it cannot write config either.
 */
export function skewOf(a: SyncVersion, b: SyncVersion): SkewReason {
  if (a.protocol !== b.protocol) return 'protocol'
  if (a.core !== 'none' && b.core !== 'none' && a.core !== b.core) return 'core'
  return null
}

/** Parses the `X-Nisso-Version` header (JSON); null when it is missing or malformed. */
export function parseVersion(raw: unknown): SyncVersion | null {
  if (typeof raw !== 'string' || raw.length > 400) return null
  try {
    const v = JSON.parse(raw) as Partial<SyncVersion>
    if (typeof v.protocol !== 'number' || typeof v.app !== 'string' || typeof v.core !== 'string') return null
    return { protocol: v.protocol, app: v.app.slice(0, 40), core: v.core.slice(0, 80) }
  } catch {
    return null
  }
}
