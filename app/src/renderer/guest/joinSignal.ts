// "Paste an invite" and "the connections" from anywhere: the settings open, and Sharing shows the other tab, with the
// form or without.
let at = -Infinity
let form = false
const listeners = new Set<() => void>()

function ask(withForm: boolean): void {
  at = Date.now()
  form = withForm
  for (const l of listeners) l()
}

export const openJoin = (): void => ask(true)
export const openConnections = (): void => ask(false)

/** What was asked for just now, if anything; once. An older wish led nowhere. */
export function takeJoin(): { form: boolean } | null {
  const recent = Date.now() - at < 5000
  at = -Infinity
  return recent ? { form } : null
}

export function onJoin(cb: () => void): () => void {
  listeners.add(cb)
  return () => void listeners.delete(cb)
}
