// "This guest's page" from anywhere: the settings open, and Sharing shows it.
let wish: { id: string; at: number } | null = null
const listeners = new Set<() => void>()

export function openGuest(id: string): void {
  wish = { id, at: Date.now() }
  for (const l of listeners) l()
}

/** The guest asked for just now, once. An older wish led nowhere. */
export function takeGuest(): string | null {
  const id = wish && Date.now() - wish.at < 5000 ? wish.id : null
  wish = null
  return id
}

export function onOpenGuest(cb: () => void): () => void {
  listeners.add(cb)
  return () => void listeners.delete(cb)
}
