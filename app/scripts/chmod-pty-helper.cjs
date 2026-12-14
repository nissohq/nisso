// node-pty's spawn-helper must be executable (pnpm/electron-builder can drop the bit -> posix_spawnp failed).
const fs = require('node:fs')
const path = require('node:path')

/** chmod 0755 on <root>/prebuilds/<platform>/spawn-helper; tolerant of missing dirs. Returns the count. */
function chmodHelpers(root) {
  let n = 0
  const pre = path.join(root, 'prebuilds')
  let dirs = []
  try { dirs = fs.readdirSync(pre) } catch { return 0 }
  for (const d of dirs) {
    const f = path.join(pre, d, 'spawn-helper')
    try { fs.chmodSync(f, 0o755); n++ } catch { /* missing */ }
  }
  return n
}
module.exports = { chmodHelpers }
// electron-builder afterPack hook for signed builds: the helper must be executable before electron-builder signs it.
module.exports.default = async function chmodAfterPack(context) {
  if (context.electronPlatformName !== 'darwin') return
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  const unpacked = path.join(app, 'Contents', 'Resources', 'app.asar.unpacked', 'node_modules', 'node-pty')
  if (chmodHelpers(unpacked) === 0) console.warn('[chmod-pty-helper] no node-pty spawn-helper found in', unpacked)
}
if (require.main === module) chmodHelpers(path.join(__dirname, '..', 'node_modules', 'node-pty'))
