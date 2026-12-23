/** Own decision (spec 27, open question 5; nisso memory carry-over): the cheapest recommended model of a main provider.
 * The built-in Hindsight's LLM and nisso_memory's extraction and digest side tasks use it. A provider without an entry
 * keeps the engine's own choice (auxiliary `auto` = the main model). */
export const CHEAPEST_MODEL: Record<string, string> = {
  anthropic: 'claude-haiku-5-5',
  openai: 'gpt-5-mini',
  'openai-api': 'gpt-5-mini',
  // The Claude subscription plugin (its catalog lists Haiku 5.5).
  'claude-subscription-directsdk-experimental': 'claude-haiku-5-5',
  openrouter: 'anthropic/claude-haiku-4.5',
  // The engine's own picks for side work. Kimi has none: which models a key may use depends on the kind of key.
  gemini: 'gemini-3.6-flash',
  deepseek: 'deepseek-flash'
}

/** The cheapest model of `provider`, or null when the app has none for it. */
export function cheapestModel(provider: string | null | undefined): string | null {
  if (!provider) return null
  return Object.prototype.hasOwnProperty.call(CHEAPEST_MODEL, provider) ? CHEAPEST_MODEL[provider] : null
}
