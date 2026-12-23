import { readHindsightEnv } from '../../main/engine/builtin-config'
import type { BuiltinLayout } from '../../main/engine/paths'

/** One short question to the model behind this machine's Hindsight: without an answer the memory cannot be worked on here. */
export async function modelAnswers(layout: BuiltinLayout, timeoutMs = 90_000): Promise<boolean> {
  const v = readHindsightEnv(layout)
  const base = v.HINDSIGHT_API_LLM_BASE_URL
  if (!base) return !!v.HINDSIGHT_API_LLM_API_KEY
  try {
    const r = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${v.HINDSIGHT_API_LLM_API_KEY ?? ''}` },
      body: JSON.stringify({ model: v.HINDSIGHT_API_LLM_MODEL, messages: [{ role: 'user', content: 'Answer with the single word OK.' }] }),
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (r.status !== 200) return false
    const a = (await r.json()) as { choices?: { message?: { content?: unknown } }[] }
    return typeof a.choices?.[0]?.message?.content === 'string'
  } catch {
    return false
  }
}
