// electron-builder config (29). The mode comes from env, never from a flag a person can forget:
// - local   (no CSC_LINK, no CSC_NAME): today's unsigned `dir` build, sealed by us (scripts/seal-app.cjs);
// - signed  (CSC_NAME or CSC_LINK, no NISSO_RELEASE): Developer ID + hardened runtime, dmg+zip, no notarization;
// - release (NISSO_RELEASE=1): signed + notarized + a draft GitHub release. Fails loudly when a secret is missing.
// PUBLISH_BUILD=1 (scripts/release/publish.mjs) is a local build that ships to users: it passes the same guards.
// Secrets are read only from process.env by name and never printed. Identity values come from src/shared/identity.json.
const IDENTITY_FILE = require('./src/shared/identity.json')

const RELEASE_SECRETS = ['CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER', 'APPLE_TEAM_ID']

const set = (v) => typeof v === 'string' && v.length > 0

/** 'local' | 'signed' | 'release' */
function modeOf(env) {
  if (env.NISSO_RELEASE === '1') return 'release'
  if (set(env.CSC_LINK) || set(env.CSC_NAME)) return 'signed'
  return 'local'
}

const dedupe = (xs) => [...new Set(xs)]

/** The engine pack kinds a release must pin (engine.lock.json); a placeholder pin (all-zero sha256) is not one. */
const RELEASE_PACK_KINDS = ['core', 'memory', 'memory-local']
const PLACEHOLDER_SHA256 = '0'.repeat(64)

/** A placeholder pin: the all-zero sha256 or a reserved `.invalid` host (scripts/engine/pack-ref.mjs). */
function isPlaceholder(ref) {
  if (!ref || ref.sha256 === PLACEHOLDER_SHA256) return true
  try {
    const host = new URL(ref.url).hostname
    return host === 'invalid' || host.endsWith('.invalid')
  } catch {
    return true
  }
}

/** The kinds the lock leaves unpinned or on a placeholder (scripts/engine/pin-packs.mjs fills them in). */
function unpinnedPacks(lock) {
  const p = lock?.packs?.['darwin-arm64'] ?? {}
  return RELEASE_PACK_KINDS.filter((k) => isPlaceholder(p[k]))
}

/** electron-builder itself calls the export with its read-config request ({ projectDir, packageKey, … }), not an
 * env: that (or no argument) means the real process.env. Tests pass a fake env and identity. */
const isBuilderRequest = (v) => v != null && typeof v === 'object' && ('projectDir' in v || 'packageKey' in v || 'configFilename' in v)

/** `files` exclusions of the production packages the main process never loads (scripts/asar-deps.cjs): computed from
 * the built out/main for a real build; tests pass their own (default none). */
module.exports = (envArg, identity = IDENTITY_FILE, asarExcludes, scanOut, lockArg) => {
  const real = envArg == null || isBuilderRequest(envArg)
  const env = real ? process.env : envArg
  const excludes = asarExcludes ?? (real ? require('./scripts/asar-deps.cjs').runtimeExcludes(__dirname) : [])
  const mode = modeOf(env)
  if (mode === 'release') {
    const missing = RELEASE_SECRETS.filter((k) => !set(env[k]))
    if (missing.length) throw new Error(`Release build: missing environment variable(s): ${missing.join(', ')}. Refusing to build an unsigned or un-notarized release.`)
    if (!identity.github) throw new Error('Release build: identity.json has no github { owner, repo } to publish to.')
  }
  const signed = mode !== 'local'
  const guarded = signed || env.PUBLISH_BUILD === '1'
  // A signed, release or published build must pin the engine packs for real (placeholder pins hide every Download button).
  if (guarded) {
    const lock = lockArg ?? (real ? require('./engine.lock.json') : null)
    const unpinned = lock ? unpinnedPacks(lock) : []
    if (unpinned.length) throw new Error(`Signed build: engine.lock.json has no real pin for ${unpinned.join(', ')}. Run scripts/engine/pin-packs.mjs with the release's packs first.`)
  }
  // The coexistence test build (DEV engine key, local file:// packs) is a local, unsigned build only.
  if (guarded && set(env.ENGINE_TEST_BUILD)) throw new Error('ENGINE_TEST_BUILD is set: the engine test overrides are for a local, unsigned test build only. Refusing a signed, release or published build.')
  // ...and the built bundles must not carry them either (a `ENGINE_TEST_BUILD=x pnpm build` before a signed run).
  if (guarded) {
    const hits = (scanOut ?? (real ? () => require('./scripts/release/test-build-scan.cjs').scanTestBuild(__dirname) : () => []))()
    if (hits.length) throw new Error(`The built bundles carry the engine test-build overrides (${hits.map((h) => `${h.file}: ${h.what}`).join('; ')}). Rebuild without ENGINE_TEST_BUILD. Refusing a signed, release or published build.`)
  }
  if (!signed && env.NISSO_EXPECT_SIGNED === '1') throw new Error('Signed build: neither CSC_LINK nor CSC_NAME is set. Refusing to build an unsigned app.')

  const mac = {
    category: 'public.app-category.productivity',
    icon: 'build/icon.icns',
    minimumSystemVersion: '13.0',
    // Info.plist strings are not run through the app's i18n (an InfoPlist.strings localization is out of scope).
    extendInfo: {
      NSAppleEventsUsageDescription: `${identity.productName} controls other apps only when you ask it to.`,
      NSScreenCaptureUsageDescription: `${identity.productName} captures the screen only when you share it with a bot.`,
      NSMicrophoneUsageDescription: `${identity.productName} listens only while you dictate. Your voice goes only to your own machine.`
    }
  }
  if (signed) {
    Object.assign(mac, {
      target: [{ target: 'dmg', arch: ['arm64'] }, { target: 'zip', arch: ['arm64'] }],
      hardenedRuntime: true,
      gatekeeperAssess: false,
      entitlements: 'build/entitlements.mac.plist',
      entitlementsInherit: 'build/entitlements.mac.inherit.plist',
      notarize: mode === 'release'
    })
  } else {
    Object.assign(mac, { target: ['dir'], identity: null, hardenedRuntime: false })
  }

  const config = {
    appId: identity.appId,
    productName: identity.productName,
    protocols: [{ name: identity.productName, schemes: dedupe([identity.scheme, ...identity.legacySchemes]) }],
    extraMetadata: { name: identity.name },
    directories: { output: 'release', buildResources: 'build' },
    // The speech recogniser's library loads its neighbours, so its whole package is unpacked.
    asarUnpack: ['**/node_modules/node-pty/**', '**/node_modules/sherpa-onnx-darwin-arm64/**'],
    files: ['out/**/*', 'package.json', ...excludes],
    // Electron's own UI strings: only the app's languages (the other ~50 .lproj locale packs are dead weight).
    electronLanguages: ['en', 'hu'],
    extraResources: [
      // Read by the previous version's updater, which downloads the engine this app needs before it installs it.
      { from: 'engine.lock.json', to: 'engine.lock.json' },
      { from: 'build/THIRD_PARTY_NOTICES.txt', to: 'THIRD_PARTY_NOTICES.txt' },
      // Liquid Glass behind the tab at the side of the screen (scripts/make-glass.sh).
      { from: 'build/glass.node', to: 'glass.node' },
      // electron-builder leaves Electron's own licence files out of a macOS app.
      { from: 'node_modules/electron/dist/LICENSE', to: 'LICENSE.electron.txt' },
      { from: 'node_modules/electron/dist/LICENSES.chromium.html', to: 'LICENSES.chromium.html' },
      // Model-provider plugins the app copies into the built-in engine's profile homes (provider-plugins.ts).
      { from: 'engine/plugins/claude-subscription-directsdk', to: 'engine-plugins/claude-subscription-directsdk', filter: ['**/*', '!**/__pycache__/**'] },
      { from: 'engine/importer', to: 'engine-importer', filter: ['**/*', '!**/__pycache__/**'] }
    ],
    // Local: seal it ourselves. Signed: only make node-pty's spawn-helper executable before electron-builder signs.
    afterPack: signed ? 'scripts/chmod-pty-helper.cjs' : 'scripts/seal-app.cjs',
    // Signed and release: a failed signing (bad .p12, wrong password) stops the build instead of uploading an unsigned DMG.
    forceCodeSigning: signed,
    mac,
    // ULFO (lzfse): smaller than the default UDZO; macOS 10.11+ (the app needs 13.0).
    dmg: { sign: false, format: 'ULFO' },
    // DMG <= 150 MB, app.asar <= 60 MB: a build over budget fails (scripts/check-size.cjs).
    afterAllArtifactBuild: 'scripts/check-size.cjs'
  }
  if (signed) config.afterSign = 'scripts/verify-signature.cjs'
  if (mode === 'release') config.publish = [{ provider: 'github', owner: identity.github.owner, repo: identity.github.repo, releaseType: 'draft' }]
  return config
}
