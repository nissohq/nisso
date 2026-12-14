// The app's identity: name, appId, URL schemes, the published-app prefix, the VAPID subject and the GitHub repo.
// The only source of these values (identity.json, and identity.legacy.json for the identity existing installs were
// built with); everything else imports them from here. Imported by main, renderer and (the JSON)
// electron-builder.config.cjs: no Node imports.
import { z } from 'zod'
import raw from './identity.json'
import legacyRaw from './identity.legacy.json'

export interface Identity {
  /** kebab, the userData folder name */
  name: string
  productName: string
  /** The main assistant's default name in the wizard ("Nisso" in the private build, "Nisso" in the public one) */
  assistantName: string
  appId: string
  /** primary URL scheme */
  scheme: string
  /** also registered and parsed */
  legacySchemes: string[]
  /** `${appId}.published.` */
  publishedPrefix: string
  legacyPublishedPrefixes: string[]
  /** mailto:… */
  vapidSubject: string
  github: { owner: string; repo: string } | null
}

const KEBAB = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/
const SCHEME = /^[a-z][a-z0-9+.-]*$/
const APP_ID = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/i
const PREFIX = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+\.$/i
const GH = /^[A-Za-z0-9_.-]+$/

const fields = z
  .object({
    name: z.string().regex(KEBAB),
    productName: z.string().trim().min(1).max(60),
    assistantName: z.string().trim().min(1).max(60),
    appId: z.string().regex(APP_ID),
    scheme: z.string().regex(SCHEME),
    legacySchemes: z.array(z.string().regex(SCHEME)),
    publishedPrefix: z.string().regex(PREFIX),
    legacyPublishedPrefixes: z.array(z.string().regex(PREFIX)),
    vapidSubject: z.string().regex(/^mailto:[^\s@]+@[^\s@]+$/),
    github: z.object({ owner: z.string().regex(GH), repo: z.string().regex(GH) }).strict().nullable()
  })
  .strict()

/** The identity existing installs were built with (identity.legacy.json). A renamed identity keeps its scheme and published prefix as legacy values. */
export const LEGACY_IDENTITY: Identity = fields.parse(legacyRaw)

const schema = fields
  .refine((v) => v.publishedPrefix === `${v.appId}.published.`, { message: 'publishedPrefix must be `${appId}.published.`', path: ['publishedPrefix'] })
  // After a rename the old launchers still call the old scheme and carry the old prefix: both must stay known.
  .refine((v) => v.name === LEGACY_IDENTITY.name || v.legacySchemes.includes(LEGACY_IDENTITY.scheme), { message: 'a renamed identity keeps the legacy scheme', path: ['legacySchemes'] })
  .refine((v) => v.name === LEGACY_IDENTITY.name || v.legacyPublishedPrefixes.includes(LEGACY_IDENTITY.publishedPrefix), { message: 'a renamed identity keeps the legacy published prefix', path: ['legacyPublishedPrefixes'] })

/** Validates an identity file; throws on a bad one. */
export function parseIdentity(v: unknown): Identity {
  return schema.parse(v)
}

export const IDENTITY: Identity = parseIdentity(raw)

/** True once the product has its own name (the switchover from the legacy userData then applies). */
export const isRenamed: boolean = IDENTITY.name !== LEGACY_IDENTITY.name

const dedupe = (xs: string[]): string[] => [...new Set(xs)]

/** Every URL scheme the app registers and parses: the primary first. */
export function allSchemes(id: Identity = IDENTITY): string[] {
  return dedupe([id.scheme, ...id.legacySchemes])
}

/** Every bundle-id prefix a published-app launcher may carry: the current first. */
export function allPublishedPrefixes(id: Identity = IDENTITY): string[] {
  return dedupe([id.publishedPrefix, ...id.legacyPublishedPrefixes])
}
