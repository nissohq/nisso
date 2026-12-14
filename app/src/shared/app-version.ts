// The app version, fixed at build time (`define` __NISSO_APP_VERSION__ in electron.vite.config.ts and
// vite.server.config.ts). Tests and unbundled runs read 'dev'.
declare const __NISSO_APP_VERSION__: string | undefined
export const APP_VERSION: string = typeof __NISSO_APP_VERSION__ === 'string' ? __NISSO_APP_VERSION__ : 'dev'
