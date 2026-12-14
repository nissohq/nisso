/** True only in the phone entry: `mobile/main.tsx` sets the flag before anything else runs. Read at call time. */
export function isMobile(): boolean {
  return (window as unknown as { __NISSO_MOBILE__?: unknown }).__NISSO_MOBILE__ === true
}
