// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { APP_NAMES, APP_PORTS, DEV_PORTS, LEGACY_PORTS, appNames, appPorts, devPorts } from './coexist'
import { IDENTITY, type Identity } from './identity'

// Nisso's identity, inlined: these names and ports are on users' machines, so a change here is a migration.
const publicIdentity: Identity = ({
  name: 'nisso', productName: 'Nisso', assistantName: 'Nisso', appId: 'app.nisso.desktop', scheme: 'nisso', legacySchemes: [],
  publishedPrefix: 'app.nisso.desktop.published.', legacyPublishedPrefixes: [], vapidSubject: 'mailto:hello@nisso.app', github: null
})
const renamed: Identity = { ...IDENTITY, name: 'other-app', productName: 'Other', legacySchemes: [IDENTITY.scheme] }

describe('coexistence names and ports', () => {
  it('every name and port comes from the identity', () => {
    expect(appNames(publicIdentity)).toEqual({
      appMcp: 'nisso-goals',
      signalSkill: 'nisso-inbox-signals',
      commentAuthor: 'nisso',
      documentsFolder: 'Nisso',
      uploadsDir: 'nisso-uploads',
      devUserData: 'nisso-dev',
      signalFence: 'nisso-signal',
      envPrefix: 'NISSO_',
      mobileEnvPrefix: 'NISSO_MOBILE_'
    })
    expect(devPorts(publicIdentity)).toEqual({ mcp: 19536, relay: 19537, apps: 19539, sharing: 21538, sharingPublic: 25538, mobilePublic: 25533 })
    expect(appPorts(publicIdentity)).toEqual({ mcp: 19531, relay: 19532, mobile: 19533, apps: 19534, tailscaleHttps: 19535, sharing: 19538, sharingHttps: 19530, sharingPublic: 23538, mobilePublic: 23533 })
  })

  it('a renamed identity (name differs from the legacy one) is namespaced too', () => {
    expect(appNames(renamed).appMcp).toBe('other-app-goals')
    expect(appNames(renamed).signalSkill).toBe('other-app-inbox-signals')
  })

  it('this tree runs under its namespaced names', () => {
    expect(APP_NAMES.appMcp).toBe('nisso-goals')
    expect(APP_PORTS.mobile).toBe(19533)
  })

  it('no port is one of the predecessor app, and names differ between identities', () => {
    for (const id of [publicIdentity, renamed]) {
      const n = appNames(id)
      const p = appPorts(id)
      const other = appNames({ ...IDENTITY, name: 'third-app', productName: 'Third' })
      for (const k of Object.keys(n) as (keyof typeof n)[]) expect(n[k]).not.toEqual(other[k])
      const legacy = new Set(Object.values(LEGACY_PORTS))
      for (const v of Object.values(p)) {
        expect(legacy.has(v)).toBe(false)
        expect(v).toBeGreaterThanOrEqual(19100)
        expect(v).toBeLessThan(25100)
      }
      expect(new Set(Object.values(p)).size).toBe(Object.keys(p).length)
      const dev = Object.values(devPorts(id))
      expect(new Set([...Object.values(p), ...dev]).size).toBe(15)
    }
  })
})
