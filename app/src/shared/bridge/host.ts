// What the phone page and the iPhone app around it say to each other (renderer/mobile/host.ts; the app has a copy of this
// file). As JSON: the page through the WebView's `postMessage`, the app as a `message` event that no window has sent.

export type PageToApp =
  /** It is drawn and listens. `url` as in a notification: `/#/inbox/<key>`; `back` as in `route`, as it was loaded anew. */
  | { type: 'ready'; url: string; back: boolean }
  /** It went somewhere. `back`: it came there from its own last place, and its history leads back. */
  | { type: 'route'; url: string; back: boolean }
  /** Asks for a session token. `fresh`: the last one was refused. */
  | { type: 'token'; id: number; fresh?: true }
  | { type: 'flushed' }
  /** A link that leads out. */
  | { type: 'open'; url: string }
  /** The app's own screens: the choice of the machine, and the settings of this phone. */
  | { type: 'machines' }
  | { type: 'settings' }

export type AppToPage =
  | { type: 'token'; id: number; token: string }
  /** `refused`: the machine let this phone go. */
  | { type: 'token'; id: number; error: 'refused' | 'offline' }
  | { type: 'go'; url: string }
  /** Save what is being edited, then say `flushed`. */
  | { type: 'flush' }
