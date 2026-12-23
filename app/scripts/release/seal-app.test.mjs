// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const { requirement, signingKey } = createRequire(import.meta.url)('../seal-app.cjs')
let dir
beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seal-'))))
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('the seal of a build without an Apple certificate', () => {
  it('without the key: ad hoc for a local build, a refusal for one that ships', () => {
    const none = path.join(dir, 'none.pem')
    expect(signingKey({}, undefined, none)).toBeNull()
    expect(() => signingKey({ PUBLISH_BUILD: '1' }, undefined, none)).toThrow(/signing key is missing/)
    expect(() => signingKey({ APP_SIGNING_KEY: none })).toThrow(/signing key is missing/)
  })

  it('refuses a key that is not the one of the certificate in the repository', () => {
    const file = path.join(dir, 'other.pem')
    fs.writeFileSync(file, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }))
    expect(() => signingKey({ APP_SIGNING_KEY: file })).toThrow(/is not the key of app-signing\.cert\.pem/)
  })

  // A changed certificate makes every Mac ask for every permission again: this must never happen by accident.
  it('the name macOS remembers never changes', () => {
    expect(requirement('app.nisso.desktop')).toBe('identifier "app.nisso.desktop" and certificate leaf = H"04e5b8db4333f6b059fdd412144980bc859fbabc"')
  })

  it.runIf(process.platform === 'darwin')('codesign understands that name', () => {
    execFileSync('csreq', [`-r=${requirement('app.nisso.desktop')}`, '-t'])
  })
})
