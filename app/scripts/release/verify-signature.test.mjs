// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { planChecks } = require('../verify-signature.cjs')

const ctx = (identity) => ({
  electronPlatformName: 'darwin',
  appOutDir: '/out/mac-arm64',
  packager: { appInfo: { productFilename: 'Nisso' }, platformSpecificBuildOptions: { identity } }
})
const APP = '/out/mac-arm64/Nisso.app'

describe('verify-signature planChecks', () => {
  it('local (identity null) checks nothing', () => {
    expect(planChecks(ctx(null), {})).toEqual([])
  })

  it('signed: codesign only (a not-yet-notarized build fails spctl)', () => {
    expect(planChecks(ctx(undefined), { CSC_NAME: 'x' })).toEqual([['codesign', '--verify', '--deep', '--strict', '--verbose=2', APP]])
  })

  it('release: codesign and spctl', () => {
    expect(planChecks(ctx(undefined), { NISSO_RELEASE: '1' })).toEqual([
      ['codesign', '--verify', '--deep', '--strict', '--verbose=2', APP],
      ['spctl', '-a', '-vv', '-t', 'exec', APP]
    ])
  })

  it('not macOS: nothing', () => {
    expect(planChecks({ ...ctx(undefined), electronPlatformName: 'linux' }, { NISSO_RELEASE: '1' })).toEqual([])
  })
})
