import type { TurnStep } from './parts/TurnSteps'

/** The engine's mark around what a tool of a server says: a line of its own, an empty one, then the text. */
const MARKED = /^\s*<untrusted_tool_result[^>]*>[\s\S]*?\n\n([\s\S]*)<\/untrusted_tool_result>\s*$/

/**
 * What `read` finds in the result of a tool. Live it is an object, stored it is text, and the JSON of a server's tool
 * stands in the engine's as text.
 */
export function inResult<T>(v: unknown, read: (o: Record<string, unknown>) => T | null, depth = 0): T | null {
  if (depth > 5) return null
  if (typeof v === 'string') {
    const text = (MARKED.exec(v)?.[1] ?? v).trim()
    if (!text.startsWith('{')) return null
    try {
      return inResult(JSON.parse(text), read, depth + 1)
    } catch {
      return null
    }
  }
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  return read(o) ?? inResult(o.result, read, depth + 1) ?? inResult(o.structuredContent, read, depth + 1)
}

/** A tool that the engine loads only when it is needed runs through another one. */
export function toolOf(s: TurnStep): string {
  const args = (s.args ?? {}) as { name?: unknown }
  return s.name === 'tool_call' && typeof args.name === 'string' ? args.name : s.name
}
