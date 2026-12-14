// electron-builder afterSign hook (signed and release builds): verify the signature before anything is packed or
// published. Local builds (identity null) are sealed and verified by adhoc-sign.cjs instead.
const { execFileSync } = require('node:child_process')
const path = require('node:path')

const { chmodHelpers } = require('./chmod-pty-helper.cjs')

const appPath = (context) => path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)

/** The argv lists the hook runs. `spctl` only for a release: a signed but not yet notarized build fails it. */
function planChecks(context, env = process.env) {
  if (context.electronPlatformName !== 'darwin') return []
  if (context.packager?.platformSpecificBuildOptions?.identity === null) return []
  const app = appPath(context)
  const checks = [['codesign', '--verify', '--deep', '--strict', '--verbose=2', app]]
  if (env.NISSO_RELEASE === '1') checks.push(['spctl', '-a', '-vv', '-t', 'exec', app])
  return checks
}

exports.planChecks = planChecks
exports.default = async function verifySignature(context) {
  const checks = planChecks(context)
  if (!checks.length) return
  const unpacked = path.join(appPath(context), 'Contents', 'Resources', 'app.asar.unpacked', 'node_modules', 'node-pty')
  if (chmodHelpers(unpacked) === 0) console.warn('[verify-signature] no node-pty spawn-helper found in', unpacked)
  for (const [cmd, ...args] of checks) execFileSync(cmd, args, { stdio: 'inherit' })
}
