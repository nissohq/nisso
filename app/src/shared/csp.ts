// Content-Security-Policy of the renderer page (electron.vite.config.ts injects it as a <meta> tag).

// Viewers (plan 3): pdf.js worker (a packaged module; blob: for its same-origin wrapper), data:/blob: images,
// the chat's local media (nisso-media:, main/media/protocol.ts), and the in-app web view frames only local pages (the same rule as PANE_URL in renderer/artifacts/links.tsx).
const VIEWER_CSP = "img-src 'self' data: blob: nisso-media:; media-src 'self' data: blob: nisso-media:; worker-src 'self' blob:; frame-src http://localhost:* http://127.0.0.1:* https://localhost:*"

export const STRICT_CSP = `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; ${VIEWER_CSP}`

// Dev needs the inline React Fast Refresh preamble and the HMR websocket.
export const DEV_CSP = `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self' ws://localhost:* http://localhost:*; ${VIEWER_CSP}`
