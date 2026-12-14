// "Someone is looking" for chat notifications: a focused desktop window or a visible phone.
let mobileVisible: () => boolean = () => false

/** Set once the phone bridge controller exists (ChatService is created before it). */
export function setMobileVisible(fn: () => boolean): void {
  mobileVisible = fn
}

export function isAttentive(desktopFocused: () => boolean): boolean {
  return desktopFocused() || mobileVisible()
}
