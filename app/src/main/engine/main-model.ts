import fs from 'node:fs'
import { join } from 'node:path'
import { parseDocument } from 'yaml'
import { readHindsightEnv, writeHindsightEnv } from './builtin-config'
import { isBridgeHindsightEnv, llmBridgeAvailable } from './llm-bridge'
import { CHEAPEST_MODEL } from './cheap-models'
import type { BuiltinLayout } from './paths'

/** The API-key env var of each provider the app sets up itself (onboarding's key step writes it into `<home>/.env`). */
export const PROVIDER_KEY_ENV: Record<string, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  // The engine's slug for OpenAI's API (the key card writes OPENAI_API_KEY for it).
  'openai-api': 'OPENAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  gemini: 'GEMINI_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  // Kimi and Kimi Code: the engine tells them apart by the key.
  'kimi-coding': 'KIMI_API_KEY'
}

/** The default profile's main model from the built-in home's config.yaml (`model.provider`, `model.default`). */
export function mainModel(layout: BuiltinLayout): { provider: string | null; model: string | null } {
  try {
    const doc = parseDocument(fs.readFileSync(join(layout.home, 'config.yaml'), 'utf8'))
    const p = doc.getIn(['model', 'provider'])
    const m = doc.getIn(['model', 'default'])
    return {
      provider: typeof p === 'string' && p.trim() ? p.trim().toLowerCase() : null,
      model: typeof m === 'string' && m.trim() ? m.trim() : null
    }
  } catch {
    return { provider: null, model: null }
  }
}

/** One value of the built-in home's `.env` (the engine's save_env_value: `KEY=value`, maybe quoted), or null. Never logged. */
export function engineEnvValue(layout: BuiltinLayout, name: string): string | null {
  let text: string
  try {
    text = fs.readFileSync(join(layout.home, '.env'), 'utf8')
  } catch {
    return null
  }
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const i = line.indexOf('=')
    if (i <= 0 || line.slice(0, i).replace(/^export\s+/, '').trim() !== name) continue
    let v = line.slice(i + 1).trim()
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1)
    return v || null
  }
  return null
}

/** The main provider's own API key in the engine's `.env` (null: none, or a provider the app does not key). */
export function mainProviderKey(layout: BuiltinLayout, provider: string | null = mainModel(layout).provider): string | null {
  const env = provider ? PROVIDER_KEY_ENV[provider] : undefined
  return env ? engineEnvValue(layout, env) : null
}

/**
 * Older cores only: the built-in Hindsight's LLM (hindsight.env, 0600) from the current main provider and its key, on
 * that provider's cheapest model (the onboarding key step's rule; review I3). Returns false and leaves the file alone
 * when there is no keyed main provider (an OAuth sign-in, a local model): Hindsight then has no LLM, as before.
 * With a core that has the LLM bridge it never writes a key (spec 2026-12-11): the engine writes the bridge's settings
 * at every Hindsight start, and a key file left by an older core is removed here. Returns false then.
 */
export function writeHindsightLlmFromMain(layout: BuiltinLayout): boolean {
  if (llmBridgeAvailable(layout)) {
    if (!isBridgeHindsightEnv(readHindsightEnv(layout))) writeHindsightEnv(layout, null)
    return false
  }
  const { provider, model } = mainModel(layout)
  const key = mainProviderKey(layout, provider)
  if (!provider || !key) return false
  const m = CHEAPEST_MODEL[provider] ?? model
  if (!m) return false
  writeHindsightEnv(layout, { provider, model: m, apiKey: key })
  return true
}
