/** True only in the phone entry: `mobile/main.tsx` sets the flag before anything else runs. Read at call time. */
export function isMobile(): boolean {
  return (window as unknown as { __NISSO_MOBILE__?: unknown }).__NISSO_MOBILE__ === true
}

/** The VPS's page inside the Mac app: the same page as the phone's, but macOS stands behind it. */
export function isInMacApp(): boolean {
  return isMobile() && / Electron\//.test(navigator.userAgent)
}

/** True only inside the iPhone app, which sets the flag before the page loads. Read at call time. */
export function isHosted(): boolean {
  return (window as unknown as { __NISSO_HOST__?: unknown }).__NISSO_HOST__ === 1
}
