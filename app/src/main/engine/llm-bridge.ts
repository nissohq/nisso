import { readPackManifest, llmBridgeEntry } from './pack-manifest'
import type { BuiltinLayout } from './paths'
import { readEngineState } from './state'

/** The env var that hands the bridge its bearer token (nisso_memory/llm_bridge.py TOKEN_ENV; never argv). */
export const LLM_BRIDGE_TOKEN_ENV = 'NISSO_LLM_BRIDGE_TOKEN'

/** The one model the bridge lists (llm_bridge.py MODEL_ID); the real model is the `nisso_hindsight` aux pin. */
export const LLM_BRIDGE_MODEL = 'nisso-aux'

/** Upstream calls at once: the bridge's `--max-concurrent` and Hindsight's HINDSIGHT_API_LLM_MAX_CONCURRENT. */
export const LLM_BRIDGE_MAX_CONCURRENT = 4

/** Hindsight's LLM timeout with the bridge (s): above the bridge's total per-request deadline (llm_bridge.py
 * TOTAL_DEADLINE, 100 s), so Hindsight never re-sends a request the bridge is still working on. */
export const HINDSIGHT_BRIDGE_LLM_TIMEOUT = 150

/** The bridge's child name: supervised, logged (`llm-bridge.log`) and reaped like the other built-in children. */
export const LLM_BRIDGE_CHILD = 'llm-bridge'

/** The active core pack declares the LLM bridge (pack.json `plugins.llmBridge`): Hindsight then gets no API key. */
export function llmBridgeAvailable(layout: BuiltinLayout): boolean {
  const id = readEngineState(layout).core.active
  if (!id) return false
  try {
    const dir = layout.runtime(id)
    const m = readPackManifest(dir)
    return m.kind === 'core' && llmBridgeEntry(dir, m) !== null
  } catch {
    return false
  }
}

/** hindsight.env points Hindsight at the bridge (written by writeHindsightBridgeEnv), not at a provider. */
export function isBridgeHindsightEnv(vars: Record<string, string>): boolean {
  return vars.HINDSIGHT_API_LLM_MODEL === LLM_BRIDGE_MODEL && /^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(vars.HINDSIGHT_API_LLM_BASE_URL ?? '')
}
