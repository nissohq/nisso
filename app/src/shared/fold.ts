/** Case- and accent-insensitive form of a string, for matching names the user types about. */
export function fold(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
}

/** A name as a tool-name segment: folded, every run of other characters one `_`, trimmed. '' when nothing is left. */
export function ownerSlug(name: string): string {
  return fold(name.trim()).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
}
