// electron-builder afterPack hook of a build without an Apple certificate: seal the whole bundle ourselves.
//
// With Nisso's own signing key the seal names the same certificate in every version (scripts/app-signing.cert.pem, made
// by us, no Apple account). macOS ties what the user allowed (microphone, folders, other apps, the Keychain) to that
// name, so an update keeps it. Without the key (contributors, CI) the seal is ad hoc: macOS then takes every build for
// a new app and asks again. Neither one is notarized. A build that ships (PUBLISH_BUILD=1) refuses to go without the key:
// a release with another seal would make everyone's Mac ask for everything again.
const { execFileSync } = require('node:child_process')
const { X509Certificate, createPrivateKey, randomBytes } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { chmodHelpers } = require('./chmod-pty-helper.cjs')

const CERT_FILE = path.join(__dirname, 'app-signing.cert.pem')
const DEFAULT_KEY = path.join(os.homedir(), '.config', 'nisso', 'app-signing-key.pem')

/** The key file to sign with; null for an ad hoc seal. Throws when a build that ships has none, or a wrong one. */
function signingKey(env = process.env, certFile = CERT_FILE, fallback = DEFAULT_KEY) {
  const file = env.APP_SIGNING_KEY || fallback
  if (!fs.existsSync(file)) {
    if (env.PUBLISH_BUILD === '1' || env.APP_SIGNING_KEY) throw new Error(`The app signing key is missing (${file}): without it an update loses the permissions people gave Nisso.`)
    return null
  }
  if (!new X509Certificate(fs.readFileSync(certFile)).checkPrivateKey(createPrivateKey(fs.readFileSync(file)))) throw new Error(`${file} is not the key of ${path.basename(certFile)}`)
  return file
}

/** What macOS remembers the app by: the same text in every version. */
function requirement(appId, certFile = CERT_FILE) {
  const sha1 = new X509Certificate(fs.readFileSync(certFile)).fingerprint.replace(/:/g, '').toLowerCase()
  return `identifier "${appId}" and certificate leaf = H"${sha1}"`
}

const run = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'ignore', 'inherit'] })

/** Signs with the key from a throwaway keychain; the user's own keychains and their search list stay as they are. */
function signWithKey(app, key, certFile = CERT_FILE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nisso-seal-'))
  const keychain = path.join(dir, 'seal.keychain-db')
  const pass = randomBytes(16).toString('hex')
  try {
    run('security', ['create-keychain', '-p', pass, keychain])
    run('security', ['unlock-keychain', '-p', pass, keychain])
    run('security', ['import', key, '-k', keychain, '-T', '/usr/bin/codesign'])
    run('security', ['import', certFile, '-k', keychain, '-T', '/usr/bin/codesign'])
    run('security', ['set-key-partition-list', '-S', 'apple-tool:,apple:', '-s', '-k', pass, keychain])
    const sha1 = new X509Certificate(fs.readFileSync(certFile)).fingerprint.replace(/:/g, '')
    run('codesign', ['--force', '--deep', '--timestamp=none', '--keychain', keychain, '--sign', sha1, app])
  } finally {
    try {
      run('security', ['delete-keychain', keychain])
    } catch {
      /* the folder goes anyway */
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function seal(app, appId, env = process.env) {
  const key = signingKey(env)
  if (key) signWithKey(app, key)
  else {
    console.warn('[seal-app] no app signing key: ad hoc seal, macOS will ask for permissions again after each build')
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' })
  }
  execFileSync('codesign', ['--verify', '--deep', '--strict', ...(key ? [`-R=${requirement(appId)}`] : []), app], { stdio: 'inherit' })
}

exports.signingKey = signingKey
exports.requirement = requirement
exports.seal = seal
exports.default = async function sealApp(context) {
  if (context.electronPlatformName !== 'darwin') return
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  // Before sealing: the unpacked node-pty helper must be executable and covered by the signature.
  const unpacked = path.join(app, 'Contents', 'Resources', 'app.asar.unpacked', 'node_modules', 'node-pty')
  if (chmodHelpers(unpacked) === 0) console.warn('[seal-app] no node-pty spawn-helper found in', unpacked)
  seal(app, context.packager.appInfo.id)
}
