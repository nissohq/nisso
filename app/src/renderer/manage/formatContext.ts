/** A context window size without its unit, e.g. `200k`. The unit comes from the locale files. */
export function formatContext(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return ''
  return n < 1000 ? String(n) : `${Math.round(n / 1000)}k`
}
