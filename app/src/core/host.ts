/**
 * The host adapter: everything the Electron-free core needs from the machine it runs on. The Mac app passes
 * `electronHost()` (`main/host-electron.ts`), the headless server `serverHost()` (`server/host.ts`).
 */

/** Seals small secrets (tokens) at rest. The Mac uses `safeStorage`, the server a 0600 key file (`fileSecretBox`). */
export interface SecretBox {
  seal(plain: string): Buffer
  open(sealed: Buffer): string
}

export interface Host {
  kind: 'mac' | 'server'
  /** A user notification: the Mac shows a system notification, the server pushes to the phone. */
  notify(n: { title: string; body: string; itemId?: string }): void
  secretBox: SecretBox
  /** `data`: the app's own state dir (the Mac's userData; on the VPS `~VPS_USER/brain`). */
  paths: { data: string }
  openExternal?(url: string): void
}
