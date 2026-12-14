// electron-builder afterPack hook: identity is null (no certificate), so seal the whole bundle
// with an ad-hoc signature. Without it only the Electron binary carries its linker signature
// and `codesign --verify` fails on the bundle.
const { execFileSync } = require('node:child_process')
const path = require('node:path')

const { chmodHelpers } = require('./chmod-pty-helper.cjs')

exports.default = async function adhocSign(context) {
  if (context.electronPlatformName !== 'darwin') return
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  // Before sealing: the unpacked node-pty helper must be executable and covered by the signature.
  const unpacked = path.join(app, 'Contents', 'Resources', 'app.asar.unpacked', 'node_modules', 'node-pty')
  if (chmodHelpers(unpacked) === 0) console.warn('[adhoc-sign] no node-pty spawn-helper found in', unpacked)
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' })
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' })
}
