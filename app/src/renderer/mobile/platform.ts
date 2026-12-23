import type { VpsViewApi } from '../../shared/vps-view'

declare global {
  interface Window {
    /** Only on the VPS's page in the Mac app (preload/vps-view.ts). */
    nissoHost?: VpsViewApi
  }
}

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

/** The VPS's page in the Mac app (renderer/desk): the interface of the Mac's window, with the VPS behind it. */
export function isVpsView(): boolean {
  return (window as unknown as { __NISSO_VPS__?: unknown }).__NISSO_VPS__ === true
}

/** The Mac's own window: what needs macOS there (Finder, its programs, its screen) works here only. */
export function isOnMac(): boolean {
  return !isMobile() && !isVpsView()
}
