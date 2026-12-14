// Build-output guard for the coexistence test build (src/main/engine/test-build.ts): a signed or release build must
// never ship its engine overrides, even when `ENGINE_TEST_BUILD=x pnpm build` ran first and electron-builder runs later
// without the env var. Scans the bundles electron-builder packs (out/main, out/preload, out/server) for:
// - the test config's marker (engineTestBuildFromEnv adds it to the inlined object);
// - a file:// engine pack url;
// - the DEV engine public key's body, when the private dev key is on this machine.
const fs = require('node:fs')
const path = require('node:path')

const TEST_BUILD_MARKER = 'ENGINE-TEST-BUILD:DO-NOT-SHIP'
const FILE_PACK_URL = /file:\/\/[^"'`\s]*engine-[A-Za-z0-9.-]+\.tar\.xz/

/** The DEV public key's base64 body (the line between the PEM markers), or null. */
function devKeyBody(appDir) {
  const f = path.join(appDir, '..', '.superpowers', 'dev-key', 'DEV-ONLY-engine-signing.pub.pem')
  try {
    return fs.readFileSync(f, 'utf8').split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('-----')) ?? null
  } catch {
    return null
  }
}

function walk(dir, out = []) {
  let entries = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (/\.(c|m)?js$/.test(e.name)) out.push(p)
  }
  return out
}

/** `[{ file, what }]` for every bundle that carries test-build overrides; empty when clean. */
function scanTestBuild(appDir, devKey = devKeyBody(appDir)) {
  const hits = []
  for (const sub of ['main', 'preload', 'server']) {
    for (const file of walk(path.join(appDir, 'out', sub))) {
      const text = fs.readFileSync(file, 'utf8')
      const rel = path.relative(appDir, file)
      if (text.includes(TEST_BUILD_MARKER)) hits.push({ file: rel, what: 'test-build marker' })
      if (FILE_PACK_URL.test(text)) hits.push({ file: rel, what: 'file:// engine pack url' })
      if (devKey && text.includes(devKey)) hits.push({ file: rel, what: 'DEV engine public key' })
    }
  }
  return hits
}

module.exports = { scanTestBuild, TEST_BUILD_MARKER, FILE_PACK_URL }
