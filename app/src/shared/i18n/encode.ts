// Apart from the texts, so that the preload can say an error without carrying them along.
export type ErrorParams = Record<string, string | number>

/** The wire form of a localized error: survives IPC (which keeps only the message) and the phone bridge. */
export function encodeError(code: string, params?: ErrorParams): string {
  return `⟦${code}⟧${JSON.stringify(params ?? {})}`
}
