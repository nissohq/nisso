// "Where it works" is one profile-wide setting shown in several places (the ◍ chip, the Screen tab, the bot's
// settings card). Whoever changes it announces it here so the others re-read it.

export const PLACE_CHANGED_EVENT = 'nisso:place-changed'

export function notifyPlaceChanged(profile: string): void {
  window.dispatchEvent(new CustomEvent<string>(PLACE_CHANGED_EVENT, { detail: profile }))
}

export function onPlaceChanged(cb: (profile: string) => void): () => void {
  const listener = (e: Event) => cb((e as CustomEvent<string>).detail)
  window.addEventListener(PLACE_CHANGED_EVENT, listener)
  return () => window.removeEventListener(PLACE_CHANGED_EVENT, listener)
}
